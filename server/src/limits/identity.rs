//! Who is asking (port of `api/src/limits/identity.ts`). The API is only reachable from the nginx
//! container, which always sets X-Rv-Client-Ip (overwriting whatever the visitor sent). X-Forwarded-For is
//! never read here.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::LazyLock;

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::HeaderMap;
use axum::http::request::Parts;
use regex::Regex;

use super::config::LIMITS;
use crate::config::js_fmt;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Visitor {
    /// The visitor's address as seen (IPv4, or IPv6).
    pub ip: String,
    /// What limits and bans count by: the IPv4 address, or the IPv6 /64 (LIMIT_IPV6_PREFIX) as "2001:db8:1:2::/64".
    pub key: String,
    /// Random id the editor keeps in localStorage (x-rv-browser): a second key, never the only one.
    pub browser: Option<String>,
}

/// `net.isIPv4`.
pub fn is_ipv4(s: &str) -> bool {
    s.parse::<Ipv4Addr>().is_ok()
}

/// `net.isIPv6` (a zone id such as `%eth0` is allowed, like Node).
pub fn is_ipv6(s: &str) -> bool {
    let (addr, zone) = match s.split_once('%') {
        Some((a, z)) => (a, Some(z)),
        None => (s, None),
    };
    zone.is_none_or(|z| !z.is_empty()) && addr.parse::<Ipv6Addr>().is_ok()
}

/// IPv6 address to 8 groups of 16 bits (None if it does not parse).
fn groups(ip: &str) -> Option<[u32; 8]> {
    static V4: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d+)\.(\d+)\.(\d+)\.(\d+)$").unwrap());
    let mut ip = ip.split('%').next().unwrap_or("").to_string();
    if let Some(c) = V4.captures(&ip.clone()) {
        let p: Vec<u32> = (1..=4).map(|i| c[i].parse::<u32>().unwrap_or(u32::MAX)).collect();
        let at = c.get(0).map(|m| m.start()).unwrap_or(0);
        let hi = ((p[0].wrapping_shl(8)) | p[1]) as i32;
        let lo = ((p[2].wrapping_shl(8)) | p[3]) as i32;
        ip = format!("{}{:x}:{:x}", &ip[..at], hi, lo);
    }
    let parts: Vec<&str> = ip.split("::").collect();
    if parts.len() > 2 {
        return None;
    }
    let a: Vec<&str> = if parts[0].is_empty() { vec![] } else { parts[0].split(':').collect() };
    let b: Vec<&str> = if parts.len() == 2 && !parts[1].is_empty() { parts[1].split(':').collect() } else { vec![] };
    let fill = if parts.len() == 2 { 8 - a.len() as i64 - b.len() as i64 } else { 0 };
    if fill < 0 {
        return None;
    }
    let all: Vec<&str> = a.iter().copied().chain(std::iter::repeat_n("0", fill as usize)).chain(b.iter().copied()).collect();
    if all.len() != 8 {
        return None;
    }
    let mut out = [0u32; 8];
    for (i, h) in all.iter().enumerate() {
        out[i] = parse_int_hex(h).filter(|n| *n <= 0xffff)?;
    }
    Some(out)
}

/// `parseInt(h, 16)` for the leading hex digits (None for NaN).
fn parse_int_hex(h: &str) -> Option<u32> {
    let h = h.trim_start();
    let h = h.strip_prefix("0x").or_else(|| h.strip_prefix("0X")).unwrap_or(h);
    let digits: String = h.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
    if digits.is_empty() {
        return None;
    }
    u32::from_str_radix(&digits, 16).ok().or(Some(u32::MAX))
}

/// `"::ffff:1.2.3.4"` becomes `"1.2.3.4"`; anything else unchanged.
pub fn normalize_ip(ip: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^::ffff:(\d+\.\d+\.\d+\.\d+)$").unwrap());
    RE.captures(ip).map(|c| c[1].to_string()).unwrap_or_else(|| ip.to_string())
}

fn mask16(bits: f64, i: usize) -> u32 {
    let keep = (bits - i as f64 * 16.0).clamp(0.0, 16.0);
    if keep == 0.0 { 0 } else { (0xffffu32.wrapping_shl((16.0 - keep) as u32 & 31)) & 0xffff }
}

/// The key limits count by: IPv4 as is, IPv6 cut to its /prefix network.
pub fn ip_key(raw: &str) -> String {
    ip_key_with(raw, LIMITS.ipv6_prefix)
}

pub fn ip_key_with(raw: &str, prefix: f64) -> String {
    static ZEROS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|:)0(:0)+(:|$)").unwrap());
    let ip = normalize_ip(raw.trim());
    if is_ipv4(&ip) {
        return ip;
    }
    if !is_ipv6(&ip) {
        return if ip.is_empty() { "unknown".into() } else { ip };
    }
    let Some(g) = groups(&ip) else { return ip };
    let bits = prefix.clamp(0.0, 128.0);
    let masked: Vec<String> = g.iter().enumerate().map(|(i, v)| format!("{:x}", v & mask16(bits, i))).collect();
    format!("{}/{}", ZEROS.replacen(&masked.join(":"), 1, "::"), js_fmt(bits))
}

/// Does `ip` fall in `cidr` ("1.2.3.0/24", "2001:db8::/32") or equal it (no prefix)?
pub fn in_cidr(raw: &str, cidr: &str) -> bool {
    let ip = normalize_ip(raw);
    let mut it = cidr.split('/');
    let net = it.next().unwrap_or("");
    let Some(len) = it.next() else { return normalize_ip(net) == ip || ip_key(&ip) == cidr };
    let bits = crate::config::js_number(len);
    if is_ipv4(&ip) && is_ipv4(net) {
        let n = |s: &str| s.split('.').fold(0u32, |a, p| (a << 8) | p.parse::<u32>().unwrap_or(0));
        let mask = if bits == 0.0 { 0 } else { 0xffff_ffffu32.wrapping_shl((32.0 - bits) as i64 as u32 & 31) };
        return n(&ip) & mask == n(net) & mask;
    }
    if is_ipv6(&ip) && is_ipv6(net) {
        let (Some(a), Some(b)) = (groups(&ip), groups(net)) else { return false };
        return (0..8).all(|i| a[i] & mask16(bits, i) == b[i] & mask16(bits, i));
    }
    false
}

/// The visitor behind a request: `remote` is the connecting address, `url` the path with its query.
pub fn visitor_from(headers: &HeaderMap, remote: Option<&str>, url: Option<&str>) -> Visitor {
    static BROWSER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{16,64}$").unwrap());
    let header = |n: &str| headers.get(n).and_then(|v| v.to_str().ok());
    let forwarded = header("x-rv-client-ip").map(str::trim);
    let ip = match forwarded {
        Some(f) if !f.is_empty() && (is_ipv4(&normalize_ip(f)) || is_ipv6(f)) => normalize_ip(f),
        _ => normalize_ip(remote.unwrap_or("unknown")),
    };
    let mut browser = header("x-rv-browser").map(str::to_string);
    if browser.as_deref().is_none_or(str::is_empty)
        && let Some(u) = url
    {
        let query = u.split_once('?').map(|(_, q)| q.split('#').next().unwrap_or("")).unwrap_or("");
        browser = url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == "browser").map(|(_, v)| v.into_owned());
    }
    Visitor { key: ip_key(&ip), ip, browser: browser.filter(|b| BROWSER.is_match(b)) }
}

/// The connecting address of a request (axum's ConnectInfo), as Node's `socket.remoteAddress` would show it.
pub fn remote_of(extensions: &axum::http::Extensions) -> Option<String> {
    extensions.get::<ConnectInfo<SocketAddr>>().map(|c| match c.0.ip() {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => v6.to_string(),
    })
}

/// The visitor of a request, computed once and cached in the request's extensions.
pub fn visitor_of(parts: &mut Parts) -> Visitor {
    if let Some(v) = parts.extensions.get::<Visitor>() {
        return v.clone();
    }
    let url = parts.uri.path_and_query().map(|p| p.as_str().to_string());
    let v = visitor_from(&parts.headers, remote_of(&parts.extensions).as_deref(), url.as_deref());
    parts.extensions.insert(v.clone());
    v
}

/// Extractor: `visitor(req)`.
impl<S: Send + Sync> FromRequestParts<S> for Visitor {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(visitor_of(parts))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys() {
        assert_eq!(ip_key_with("1.2.3.4", 64.0), "1.2.3.4");
        assert_eq!(ip_key_with("::ffff:1.2.3.4", 64.0), "1.2.3.4");
        assert_eq!(ip_key_with("2001:db8:1:2:3:4:5:6", 64.0), "2001:db8:1:2::/64");
        assert_eq!(ip_key_with("2001:db8::1", 48.0), "2001:db8::/48");
        assert_eq!(ip_key_with("2001:db8:1:2:3:4:5:6", 128.0), "2001:db8:1:2:3:4:5:6/128");
        assert_eq!(ip_key_with("fe80::1%eth0", 64.0), "fe80::/64");
        assert_eq!(ip_key_with("", 64.0), "unknown");
        assert_eq!(ip_key_with("nope", 64.0), "nope");
    }

    #[test]
    fn cidrs() {
        assert!(in_cidr("1.2.3.4", "1.2.3.0/24"));
        assert!(!in_cidr("1.2.4.4", "1.2.3.0/24"));
        assert!(in_cidr("1.2.3.4", "0.0.0.0/0"));
        assert!(in_cidr("2001:db8:1::5", "2001:db8::/32"));
        assert!(in_cidr("1.2.3.4", "1.2.3.4"));
        assert!(in_cidr("2001:db8:1:2::9", "2001:db8:1:2::/64"));
    }

    #[test]
    fn visitors() {
        let mut h = HeaderMap::new();
        h.insert("x-rv-client-ip", " 2001:db8:1:2:3:4:5:6 ".parse().unwrap());
        let v = visitor_from(&h, Some("10.0.0.1"), Some("/api/x?browser=abcdefghijklmnop1234"));
        assert_eq!(v.ip, "2001:db8:1:2:3:4:5:6");
        assert_eq!(v.key, "2001:db8:1:2::/64");
        assert_eq!(v.browser.as_deref(), Some("abcdefghijklmnop1234"));
        h.insert("x-rv-client-ip", "garbage".parse().unwrap());
        h.insert("x-rv-browser", "short".parse().unwrap());
        let v = visitor_from(&h, Some("::ffff:10.0.0.1"), None);
        assert_eq!(v.ip, "10.0.0.1");
        assert_eq!(v.browser, None);
    }
}
