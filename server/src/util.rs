//! Small helpers shared by every group: random ids and tokens (nanoid's `customAlphabet`, `randomBytes`),
//! base64url, and constant-time comparison (`timingSafeEqual`).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

/// `customAlphabet(alphabet, len)()`: `len` characters picked uniformly from `alphabet` (ASCII).
pub fn random_id(alphabet: &str, len: usize) -> String {
    let chars = alphabet.as_bytes();
    (0..len).map(|_| chars[rand::random_range(0..chars.len())] as char).collect()
}

/// `randomBytes(n)`.
pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    rand::fill(&mut buf[..]);
    buf
}

/// `randomBytes(n).toString('hex')`.
pub fn random_hex(n: usize) -> String {
    hex(&random_bytes(n))
}

/// `randomBytes(n).toString('base64url')`.
pub fn random_base64url(n: usize) -> String {
    base64url(&random_bytes(n))
}

/// Lowercase hex.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `Buffer.from(s, 'hex')`: decodes pairs of hex digits and stops at the first invalid pair, like Node.
pub fn from_hex(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len() / 2);
    for pair in b.chunks_exact(2) {
        let (Some(h), Some(l)) = ((pair[0] as char).to_digit(16), (pair[1] as char).to_digit(16)) else { break };
        out.push((h * 16 + l) as u8);
    }
    out
}

/// `buf.toString('base64url')` (no padding).
pub fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// `a.length === b.length && timingSafeEqual(a, b)`.
pub fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_hex() {
        let id = random_id("abc", 8);
        assert_eq!(id.len(), 8);
        assert!(id.chars().all(|c| "abc".contains(c)));
        assert_eq!(random_hex(16).len(), 32);
        assert_eq!(random_base64url(18).len(), 24);
        assert_eq!(from_hex("0aff"), vec![10, 255]);
        assert_eq!(from_hex("0az1"), vec![10]);
        assert!(timing_safe_eq(b"ab", b"ab"));
        assert!(!timing_safe_eq(b"ab", b"abc"));
        assert!(!timing_safe_eq(b"ab", b"ac"));
    }
}
