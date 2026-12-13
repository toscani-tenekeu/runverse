//! Port of api/src/fuel/config.ts: the hosted-plans settings. Off unless FUEL_TOPUPS=true (or
//! HOSTED_PLANS=true) and every required setting is there.

use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq)]
pub struct FuelConfig {
    /// Where visitors reach Runverse, e.g. https://runverse.example.com (no trailing slash).
    pub public_url: String,
    /// OAuth client registered with KmerHosting for this install.
    pub client_id: String,
    /// Server-side key allowed to ask KmerHosting for a payment. Never sent to a browser or logged.
    pub api_key: String,
    pub api_url: String,
    pub oauth_url: String,
    pub authorize_url: String,
    /// One top-up: its price in millionths of a US dollar, and the fuel it adds.
    pub price_micros: u64,
    pub fuel: u64,
    /// How often running projects are metered.
    pub meter_ms: u64,
}

fn loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

fn url(name: &str, value: &str) -> Result<String, String> {
    // new URL() throws a TypeError "Invalid URL" in Node; the message only reaches the log.
    let parsed = url::Url::parse(value).map_err(|_| "Invalid URL".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback(host)) {
        return Err(format!("{name} must be an https:// address"));
    }
    Ok(value.trim_end_matches('/').to_string())
}

fn positive(name: &str, value: &str) -> Result<u64, String> {
    let n = crate::config::js_number(value);
    if !(n.is_finite() && n.fract() == 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0) {
        return Err(format!("{name} must be a whole number above 0"));
    }
    Ok(n as u64)
}

/// `Ok(None)` when top-ups are off; `Err` when they are asked for but cannot work.
pub fn fuel_config(env: &HashMap<String, String>) -> Result<Option<FuelConfig>, String> {
    let get = |name: &str| env.get(name).map(|v| v.trim().to_string());
    let on = |name: &str| get(name).is_some_and(|v| v.to_lowercase() == "true");
    if !on("FUEL_TOPUPS") && !on("HOSTED_PLANS") {
        return Ok(None);
    }
    let required = |name: &str| match get(name) {
        Some(v) if !v.is_empty() => Ok(v),
        _ => Err(format!("{name} is not set")),
    };
    let optional = |name: &str, fallback: &str| match get(name) {
        Some(v) if !v.is_empty() => v,
        _ => fallback.to_string(),
    };
    Ok(Some(FuelConfig {
        public_url: url("FUEL_PUBLIC_URL", &required("FUEL_PUBLIC_URL")?)?,
        client_id: required("FUEL_KH_CLIENT_ID")?,
        api_key: required("FUEL_KH_API_KEY")?,
        api_url: url("FUEL_KH_API_URL", &optional("FUEL_KH_API_URL", "https://api.kmerhosting.com"))?,
        oauth_url: url("FUEL_KH_OAUTH_URL", &optional("FUEL_KH_OAUTH_URL", "https://mcp.kmerhosting.com/oauth"))?,
        authorize_url: url(
            "FUEL_KH_AUTHORIZE_URL",
            &optional("FUEL_KH_AUTHORIZE_URL", "https://dash.kmerhosting.com/oauth/authorize"),
        )?,
        price_micros: positive("FUEL_PACK_USD_MICROS", &optional("FUEL_PACK_USD_MICROS", "3000000"))?,
        fuel: positive("FUEL_PACK_FUEL", &optional("FUEL_PACK_FUEL", "4000"))?,
        meter_ms: positive("FUEL_METER_SECONDS", &optional("FUEL_METER_SECONDS", "60"))? * 1000,
    }))
}

/// [`fuel_config`] over the process environment.
pub fn from_env() -> Result<Option<FuelConfig>, String> {
    fuel_config(&std::env::vars().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn off_by_default() {
        assert_eq!(fuel_config(&env(&[])), Ok(None));
        assert_eq!(fuel_config(&env(&[("FUEL_TOPUPS", "yes")])), Ok(None));
    }

    #[test]
    fn required_and_defaults() {
        assert_eq!(fuel_config(&env(&[("HOSTED_PLANS", " TRUE ")])), Err("FUEL_PUBLIC_URL is not set".into()));
        let c = fuel_config(&env(&[
            ("FUEL_TOPUPS", "true"),
            ("FUEL_PUBLIC_URL", "https://rv.example.com//"),
            ("FUEL_KH_CLIENT_ID", "c"),
            ("FUEL_KH_API_KEY", "k"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(c.public_url, "https://rv.example.com");
        assert_eq!(c.price_micros, 3_000_000);
        assert_eq!(c.fuel, 4000);
        assert_eq!(c.meter_ms, 60_000);
        assert_eq!(c.api_url, "https://api.kmerhosting.com");
    }

    #[test]
    fn checks_values() {
        let base = [("FUEL_TOPUPS", "true"), ("FUEL_KH_CLIENT_ID", "c"), ("FUEL_KH_API_KEY", "k")];
        let mut e = env(&base);
        e.insert("FUEL_PUBLIC_URL".into(), "http://rv.example.com".into());
        assert_eq!(fuel_config(&e), Err("FUEL_PUBLIC_URL must be an https:// address".into()));
        e.insert("FUEL_PUBLIC_URL".into(), "http://localhost:3000".into());
        assert!(fuel_config(&e).is_ok());
        e.insert("FUEL_PACK_FUEL".into(), "1.5".into());
        assert_eq!(fuel_config(&e), Err("FUEL_PACK_FUEL must be a whole number above 0".into()));
    }
}
