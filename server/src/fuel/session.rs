//! Port of api/src/fuel/session.ts: signed, short-lived cookies for the fuel wallet. They are separate
//! from Runverse's own sign-in and open nothing but the wallet.

use hmac::{Hmac, KeyInit, Mac};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::Sha256;

use crate::config::now_ms;
use crate::util::{base64url, timing_safe_eq};

/// The account session cookie.
pub const SESSION: &str = "rv_account";
/// The short cookie that carries the OAuth state during sign-in.
pub const LOGIN: &str = "rv_fuel_login";
/// The account session lasts 30 days.
pub const SESSION_S: i64 = 30 * 86_400;

#[derive(Clone)]
pub struct Cookies {
    secret: String,
    secure: bool,
}

impl Cookies {
    /// `cookies(secret, secure)`. With `secure`, names get the `__Host-` prefix, which stops a sibling
    /// subdomain (such as a project preview) from planting the cookie.
    pub fn new(secret: impl Into<String>, secure: bool) -> Self {
        Cookies { secret: secret.into(), secure }
    }

    fn prefix(&self) -> &'static str {
        if self.secure { "__Host-" } else { "" }
    }

    fn sign(&self, name: &str, payload: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).expect("hmac key");
        mac.update(format!("{name}.{payload}").as_bytes());
        base64url(&mac.finalize().into_bytes())
    }

    fn header(&self, name: &str, value: &str, max_age: i64) -> String {
        format!(
            "{}{name}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{}",
            self.prefix(),
            if self.secure { "; Secure" } else { "" }
        )
    }

    /// A Set-Cookie value holding `data` plus `exp`, signed.
    pub fn set<T: Serialize>(&self, name: &str, data: &T, max_age: i64) -> String {
        let mut v = serde_json::to_value(data).unwrap_or(Value::Null);
        if let Value::Object(m) = &mut v {
            m.insert("exp".into(), Value::from(now_ms() + max_age * 1000));
        }
        let payload = base64url(serde_json::to_string(&v).unwrap_or_default().as_bytes());
        let sig = self.sign(name, &payload);
        self.header(name, &format!("{payload}.{sig}"), max_age)
    }

    /// A Set-Cookie value that removes the cookie.
    pub fn clear(&self, name: &str) -> String {
        self.header(name, "", 0)
    }

    /// The cookie's data when it is present, signed by us and not expired.
    pub fn get<T: DeserializeOwned>(&self, name: &str, cookie_header: Option<&str>) -> Option<T> {
        let full = format!("{}{name}=", self.prefix());
        let raw = cookie_header?.split(';').map(str::trim).find(|p| p.starts_with(&full))?[full.len()..].to_string();
        let mut parts = raw.split('.');
        let payload = parts.next().filter(|p| !p.is_empty())?;
        let signature = parts.next().filter(|p| !p.is_empty())?;
        if !timing_safe_eq(self.sign(name, payload).as_bytes(), signature.as_bytes()) {
            return None;
        }
        use base64::Engine as _;
        // Node's base64url decoder is lenient; accept padding too.
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
        let data: Value = serde_json::from_slice(&bytes).ok()?;
        let exp = data.get("exp").and_then(Value::as_f64)?;
        if exp <= now_ms() as f64 {
            return None;
        }
        serde_json::from_value(data).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Serialize, Deserialize, PartialEq, Debug)]
    struct User {
        id: String,
        email: String,
    }

    #[test]
    fn round_trip() {
        let jar = Cookies::new("s3cret", true);
        let u = User { id: "1".into(), email: "a@b".into() };
        let set = jar.set(SESSION, &u, 60);
        assert!(set.starts_with("__Host-rv_account="));
        assert!(set.ends_with("; Path=/; Max-Age=60; HttpOnly; SameSite=Lax; Secure"));
        let value = set.split(';').next().unwrap();
        assert_eq!(jar.get::<User>(SESSION, Some(&format!("x=1; {value}"))), Some(u));
        let other = Cookies::new("other", true);
        assert_eq!(other.get::<User>(SESSION, Some(value)), None);
        assert_eq!(jar.clear(LOGIN), "__Host-rv_fuel_login=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure");
        let expired = jar.set(SESSION, &User { id: "1".into(), email: String::new() }, -1);
        assert_eq!(jar.get::<User>(SESSION, Some(expired.split(';').next().unwrap())), None);
    }
}
