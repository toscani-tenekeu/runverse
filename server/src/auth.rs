//! Sign-in for self-hosted installs (port of `api/src/auth.ts`). A username and password are generated
//! when sign-in is switched on and printed once; `$DATA_DIR/auth.json` keeps the scrypt hash and the
//! session signing secret. Switch it on or off, or get a new password, with `runverse-server auth-cli`
//! (`./scripts/auth.sh`). `RUNVERSE_AUTH` only sets the starting state the first time the API runs.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use anyhow::Context as _;
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::config::{js_number, now_ms};
use crate::util;

/// The session cookie's name.
pub const COOKIE: &str = "rv_session";
pub const SESSION_MS: i64 = 7 * 86_400_000;
const PASSWORD_ALPHABET: &str = "23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";

/// The content of auth.json (key order as JSON.stringify wrote it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stored {
    pub enabled: bool,
    pub username: String,
    pub salt: String,
    pub hash: String,
    pub secret: String,
}

/// New credentials to show once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

/// A fresh session cookie value and its lifetime in seconds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub value: String,
    pub max_age: i64,
}

/// `scryptSync(password, salt, 32).toString('hex')` with Node's defaults (N=16384, r=8, p=1).
pub fn derive(password: &str, salt: &str) -> String {
    let params = scrypt::Params::new(14, 8, 1).expect("valid scrypt params");
    let mut out = [0u8; 32];
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out).expect("32-byte output");
    util::hex(&out)
}

fn sign(s: &Stored, payload: &str) -> String {
    let key = format!("{}{}", s.secret, s.hash);
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key.as_bytes()).expect("HMAC takes any key size");
    mac.update(payload.as_bytes());
    util::base64url(&mac.finalize().into_bytes())
}

/// The lines printed when credentials are generated.
pub fn credentials_banner(username: &str, password: &str, why: &str) -> String {
    let line = "─".repeat(58);
    [
        String::new(),
        line.clone(),
        format!(" Runverse sign-in ({why})"),
        String::new(),
        format!("   Username: {username}"),
        format!("   Password: {password}"),
        String::new(),
        " Save it now: the password is stored hashed and is not shown again.".into(),
        " New password:  ./scripts/auth.sh reset      Turn off:  ./scripts/auth.sh off".into(),
        line,
        String::new(),
    ]
    .join("\n")
}

/// auth.json, re-read whenever its modification time changes (auth-cli edits it while the server runs).
pub struct Auth {
    dir: PathBuf,
    file: PathBuf,
    start_enabled: bool,
    cache: Mutex<Option<(SystemTime, Stored)>>,
}

impl Auth {
    pub fn new(data_dir: &Path, start_enabled: bool) -> Self {
        Auth { dir: data_dir.to_path_buf(), file: data_dir.join("auth.json"), start_enabled, cache: Mutex::new(None) }
    }

    /// Path of auth.json.
    pub fn file(&self) -> &Path {
        &self.file
    }

    /// The stored settings; None before the first start. Errors when the file cannot be read or parsed.
    pub fn read(&self) -> anyhow::Result<Option<Stored>> {
        let meta = match std::fs::metadata(&self.file) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).context("reading auth.json"),
        };
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, stored)) = cache.as_ref()
            && *at == mtime
        {
            return Ok(Some(stored.clone()));
        }
        let text = std::fs::read_to_string(&self.file).context("reading auth.json")?;
        let stored: Stored = serde_json::from_str(&text).context("parsing auth.json")?;
        *cache = Some((mtime, stored.clone()));
        Ok(Some(stored))
    }

    fn write(&self, stored: &Stored) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut f = opts.open(&self.file).context("writing auth.json")?;
        f.write_all(serde_json::to_string(stored)?.as_bytes())?;
        *self.cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(())
    }

    /// New password, same username and signing secret. Sessions are tied to the password, so the old ones end.
    fn with_new_password(&self, enabled: bool) -> anyhow::Result<(Stored, String)> {
        let prev = self.read()?;
        let password = util::random_id(PASSWORD_ALPHABET, 16);
        let salt = util::random_hex(16);
        let stored = Stored {
            enabled,
            username: prev.as_ref().map(|p| p.username.clone()).unwrap_or_else(|| "admin".into()),
            hash: derive(&password, &salt),
            salt,
            secret: prev.map(|p| p.secret).unwrap_or_else(|| util::random_hex(32)),
        };
        self.write(&stored)?;
        Ok((stored, password))
    }

    /// `initAuth`: the very first run applies RUNVERSE_AUTH and, if on, prints the credentials.
    pub fn init(&self) -> anyhow::Result<()> {
        if self.read()?.is_some() {
            return Ok(());
        }
        if self.start_enabled {
            let (stored, password) = self.with_new_password(true)?;
            println!("{}", credentials_banner(&stored.username, &password, "generated for this install"));
        } else {
            self.write(&Stored {
                enabled: false,
                username: "admin".into(),
                salt: String::new(),
                hash: String::new(),
                secret: util::random_hex(32),
            })?;
        }
        Ok(())
    }

    pub fn is_enabled(&self) -> anyhow::Result<bool> {
        Ok(self.read()?.is_some_and(|s| s.enabled))
    }

    /// `authStatus`: (enabled, username).
    pub fn status(&self) -> anyhow::Result<(bool, String)> {
        let s = self.read()?;
        Ok((s.as_ref().is_some_and(|s| s.enabled), s.map(|s| s.username).unwrap_or_else(|| "admin".into())))
    }

    /// `switchOn`: None when already on.
    pub fn switch_on(&self) -> anyhow::Result<Option<Credentials>> {
        if self.is_enabled()? {
            return Ok(None);
        }
        let (stored, password) = self.with_new_password(true)?;
        Ok(Some(Credentials { username: stored.username, password }))
    }

    pub fn switch_off(&self) -> anyhow::Result<()> {
        if let Some(s) = self.read()? {
            self.write(&Stored { enabled: false, ..s })?;
        }
        Ok(())
    }

    pub fn reset_password(&self) -> anyhow::Result<Credentials> {
        let (stored, password) = self.with_new_password(true)?;
        Ok(Credentials { username: stored.username, password })
    }

    /// `checkLogin`: the password is checked before the name, so timing does not leak which was wrong.
    pub fn check_login(&self, username: &str, password: &str) -> anyhow::Result<bool> {
        let Some(s) = self.read()?.filter(|s| s.enabled) else { return Ok(false) };
        let a = util::from_hex(&derive(password, &s.salt));
        let b = util::from_hex(&s.hash);
        // Node's timingSafeEqual throws on different lengths (a broken hash): the request fails.
        anyhow::ensure!(a.len() == b.len(), "Input buffers must have the same byte length");
        Ok(util::timing_safe_eq(&a, &b) && username.trim().to_lowercase() == s.username.to_lowercase())
    }

    /// `newSession`: `<exp>.<signature>`.
    pub fn new_session(&self) -> anyhow::Result<Session> {
        let s = self.read()?.context("auth.json is missing")?;
        let exp = (now_ms() + SESSION_MS).to_string();
        Ok(Session { value: format!("{exp}.{}", sign(&s, &exp)), max_age: SESSION_MS / 1000 })
    }

    pub fn username(&self) -> anyhow::Result<String> {
        Ok(self.read()?.map(|s| s.username).unwrap_or_else(|| "admin".into()))
    }

    /// `validSession(req.headers.cookie)`.
    pub fn valid_session(&self, cookie_header: Option<&str>) -> anyhow::Result<bool> {
        let prefix = format!("{COOKIE}=");
        let raw = cookie_header.and_then(|h| h.split(';').map(str::trim).find(|p| p.starts_with(&prefix))).map(|p| &p[prefix.len()..]);
        let Some(raw) = raw.filter(|r| !r.is_empty()) else { return Ok(false) };
        let mut parts = raw.split('.');
        let (exp, sig) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        // `Number(exp) < Date.now()`: like the TS, a value that is not a number (NaN) is not "expired".
        if exp.is_empty() || sig.is_empty() || js_number(exp) < now_ms() as f64 {
            return Ok(false);
        }
        let Some(s) = self.read()?.filter(|s| s.enabled) else { return Ok(false) };
        Ok(util::timing_safe_eq(sign(&s, exp).as_bytes(), sig.as_bytes()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("rv-auth-{}", util::random_hex(6)));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn scrypt_matches_node() {
        // node -e "console.log(require('crypto').scryptSync('hunter2','abcd',32).toString('hex'))"
        assert_eq!(derive("hunter2", "abcd"), "cecbcdf8acc396e85070ab93c610abf62dd1dc126f887196b2c3953c260d82bc");
        assert_eq!(derive("x", "y").len(), 64);
        assert_ne!(derive("x", "y"), derive("x", "z"));
        // createHmac('sha256', 'sec' + 'hh').update('123').digest('base64url')
        let s = Stored { enabled: true, username: "admin".into(), salt: String::new(), hash: "hh".into(), secret: "sec".into() };
        assert_eq!(sign(&s, "123"), "8-veFYzZXj3FpxeOWAAGbyz07PFahAJxskiOCAqE6fw");
    }

    #[test]
    fn login_and_sessions() {
        let dir = tmp();
        let auth = Auth::new(&dir, false);
        auth.init().unwrap();
        assert!(!auth.is_enabled().unwrap());
        assert!(!auth.check_login("admin", "x").unwrap());
        let creds = auth.switch_on().unwrap().unwrap();
        assert_eq!(creds.password.len(), 16);
        assert!(auth.switch_on().unwrap().is_none());
        assert!(auth.check_login(" ADMIN ", &creds.password).unwrap());
        assert!(!auth.check_login("admin", "wrong").unwrap());
        assert!(!auth.check_login("root", &creds.password).unwrap());

        let session = auth.new_session().unwrap();
        assert_eq!(session.max_age, 604_800);
        let header = format!("a=b; {COOKIE}={}", session.value);
        assert!(auth.valid_session(Some(&header)).unwrap());
        assert!(!auth.valid_session(Some("rv_session=1.abc")).unwrap(), "expired");
        assert!(!auth.valid_session(None).unwrap());
        let tampered = format!("{COOKIE}={}x", session.value);
        assert!(!auth.valid_session(Some(&tampered)).unwrap());

        // A new password signs everyone out.
        let again = auth.reset_password().unwrap();
        assert!(!auth.valid_session(Some(&header)).unwrap());
        assert!(auth.check_login("admin", &again.password).unwrap());
        auth.switch_off().unwrap();
        assert!(!auth.is_enabled().unwrap());
        assert!(!auth.check_login("admin", &again.password).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(auth.file()).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn banner() {
        let b = credentials_banner("admin", "pw", "switched on");
        assert!(b.starts_with('\n'));
        assert!(b.contains(" Runverse sign-in (switched on)\n\n   Username: admin\n   Password: pw\n"));
        assert!(b.ends_with(&format!("{}\n", "─".repeat(58))));
    }
}
