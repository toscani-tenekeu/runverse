//! Core settings read from the environment (the constants at the top of `api/src/server.ts`, `auth.ts`,
//! `db.ts` and `piston.ts`), plus helpers that reproduce JavaScript's number parsing so every group reads
//! its variables exactly like the TypeScript did.

use std::path::PathBuf;

/// `Math.round(x)`: halves round toward +infinity.
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// `Number(s)` for a string, as JavaScript does it: surrounding whitespace is ignored, `""` is 0,
/// `0x`/`0o`/`0b` prefixes, `Infinity`, decimals and exponents are accepted; anything else is NaN.
pub fn js_number(s: &str) -> f64 {
    let t = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if t.is_empty() {
        return 0.0;
    }
    let radix = |p: &str, r: u32| -> Option<f64> {
        let digits = t.strip_prefix(p).or_else(|| t.strip_prefix(&p.to_uppercase()))?;
        if digits.is_empty() {
            return Some(f64::NAN);
        }
        let mut v = 0f64;
        for c in digits.chars() {
            let d = c.to_digit(r)?;
            v = v * r as f64 + d as f64;
        }
        Some(v)
    };
    for (p, r) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if t.len() >= 2 && t[..2].eq_ignore_ascii_case(p) {
            return radix(p, r).unwrap_or(f64::NAN);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // Only plain decimal notation: Rust would also accept "inf", "nan", which JS does not.
    let ok = t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'));
    if !ok {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Number(process.env[name] ?? d)`: unset gives `d`, set (even empty) is parsed like JS (so `""` is 0).
pub fn env_number(name: &str, d: f64) -> f64 {
    match std::env::var(name) {
        Ok(v) => js_number(&v),
        Err(_) => d,
    }
}

/// `v && Number.isFinite(Number(v)) ? Number(v) : d` (workspace/config.ts, db/engines.ts).
pub fn env_num_or(name: &str, d: f64) -> f64 {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => {
            let n = js_number(&v);
            if n.is_finite() { n } else { d }
        }
        _ => d,
    }
}

/// `process.env[name] ?? d`.
pub fn env_str(name: &str, d: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| d.to_string())
}

/// `String(n)` for a JavaScript number (integers without a decimal point).
pub fn js_fmt(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        format!("{n}")
    }
}

/// Milliseconds since the Unix epoch (`Date.now()`).
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct Config {
    /// `RUNVERSE_VERSION || package version || 'dev'`.
    pub version: String,
    /// `RUNVERSE_COMMIT || 'unknown'`.
    pub commit: String,
    /// `PORT` (3000).
    pub port: u16,
    /// `DATA_DIR` (`./data`): runverse.db, databases.db, auth.json.
    pub data_dir: PathBuf,
    /// `PISTON_URL` (`http://localhost:2000`).
    pub piston_url: String,
    /// `RUNVERSE_AUTH` (true): starting state of sign-in, used only on the very first start.
    pub auth_start_enabled: bool,
    /// `RUNS_PER_MINUTE` (30): rate limit of /api/run and /api/terminal (per route).
    pub runs_per_minute: f64,
    /// `SHARES_PER_HOUR` (20): rate limit of POST /api/snippets.
    pub shares_per_hour: f64,
    /// `MAX_WORKSPACE_MB` (100).
    pub max_workspace_mb: f64,
    /// `MAX_WORKSPACE_MB * 1024 * 1024`: biggest total of file contents in a run or share link.
    pub max_total_bytes: f64,
    /// Fastify's bodyLimit: `ceil(MAX_TOTAL_BYTES * 1.5) + 1 MiB`.
    pub body_limit: usize,
    /// `FUEL_PUBLIC_URL || WS_APP_ORIGIN` (trimmed, no trailing slash), parsed to an origin for the CSRF check.
    pub app_origin: Option<String>,
}

impl Config {
    pub fn from_env() -> Self {
        let version = std::env::var("RUNVERSE_VERSION")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
        let commit = std::env::var("RUNVERSE_COMMIT").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "unknown".into());
        let port = js_number(&env_str("PORT", "3000"));
        let max_workspace_mb = env_number("MAX_WORKSPACE_MB", 100.0);
        let max_total_bytes = max_workspace_mb * 1024.0 * 1024.0;
        let body_limit = (max_total_bytes * 1.5).ceil() + 1024.0 * 1024.0;
        let auth = env_str("RUNVERSE_AUTH", "true").to_lowercase();
        let origin = std::env::var("FUEL_PUBLIC_URL")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var("WS_APP_ORIGIN").ok())
            .unwrap_or_default();
        Config {
            version,
            commit,
            port: if port.is_finite() && (0.0..=65535.0).contains(&port) { port as u16 } else { 3000 },
            data_dir: PathBuf::from(env_str("DATA_DIR", "./data")),
            piston_url: env_str("PISTON_URL", "http://localhost:2000"),
            auth_start_enabled: !["false", "0", "off", "no"].contains(&auth.as_str()),
            runs_per_minute: env_number("RUNS_PER_MINUTE", 30.0),
            shares_per_hour: env_number("SHARES_PER_HOUR", 20.0),
            max_workspace_mb,
            max_total_bytes,
            body_limit: if body_limit.is_finite() && body_limit > 0.0 { body_limit as usize } else { 1024 * 1024 },
            app_origin: origin_of(origin.trim().trim_end_matches('/')),
        }
    }

    /// Settings for tests: a data folder of its own, defaults otherwise.
    pub fn for_tests(data_dir: PathBuf) -> Self {
        Config {
            version: "test".into(),
            commit: "unknown".into(),
            port: 0,
            data_dir,
            piston_url: "http://127.0.0.1:9".into(),
            auth_start_enabled: false,
            runs_per_minute: 30.0,
            shares_per_hour: 20.0,
            max_workspace_mb: 100.0,
            max_total_bytes: 100.0 * 1024.0 * 1024.0,
            body_limit: 158 * 1024 * 1024,
            app_origin: None,
        }
    }
}

/// `new URL(s).origin` (None when empty or not a URL).
pub fn origin_of(s: &str) -> Option<String> {
    if s.is_empty() {
        return None;
    }
    let u = url::Url::parse(s).ok()?;
    let o = u.origin();
    o.is_tuple().then(|| o.ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_javascript() {
        assert_eq!(js_number(""), 0.0);
        assert_eq!(js_number(" 12 "), 12.0);
        assert_eq!(js_number("0x10"), 16.0);
        assert_eq!(js_number("1e3"), 1000.0);
        assert_eq!(js_number("0.5"), 0.5);
        assert!(js_number("abc").is_nan());
        assert!(js_number("inf").is_nan());
        assert_eq!(js_number("Infinity"), f64::INFINITY);
        assert_eq!(js_fmt(100.0), "100");
        assert_eq!(js_fmt(0.5), "0.5");
    }

    #[test]
    fn origins() {
        assert_eq!(origin_of("https://runverse.example.com/x").as_deref(), Some("https://runverse.example.com"));
        assert_eq!(origin_of("http://a.b:80").as_deref(), Some("http://a.b"));
        assert_eq!(origin_of("nope"), None);
    }
}
