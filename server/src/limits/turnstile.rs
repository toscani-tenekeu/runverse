//! Cloudflare Turnstile on "New project" and copies (port of `api/src/limits/turnstile.ts`): on only when
//! TURNSTILE_SITE_KEY and TURNSTILE_SECRET are set. The token comes in `x-turnstile-token`.

use std::time::Duration;

use super::config::LIMITS;

const VERIFY: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/// None: passed (or the check is off, or Cloudflare did not answer). Some: the message of a 403.
pub async fn verify_turnstile(http: &reqwest::Client, token: Option<&str>, ip: &str) -> Option<String> {
    if !LIMITS.turnstile.enabled() {
        return None;
    }
    let Some(token) = token.filter(|t| !t.is_empty() && t.chars().count() <= 2048) else {
        return Some("Please complete the check that you are not a robot, then try again.".into());
    };
    let form = [("secret", LIMITS.turnstile.secret.as_str()), ("response", token), ("remoteip", ip)];
    let res = http.post(VERIFY).form(&form).timeout(Duration::from_secs(8)).send().await;
    // Cloudflare not answering must not lock everyone out: the other limits still apply.
    let Ok(res) = res else { return None };
    let Ok(data) = res.json::<serde_json::Value>().await else { return None };
    if data.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        None
    } else {
        Some("The robot check did not pass. Reload the page and try again.".into())
    }
}
