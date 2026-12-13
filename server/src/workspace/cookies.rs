//! Cookies of project previews (port of `api/src/workspace/cookies.ts`): which cookie names a preview set,
//! so only those are passed back to it, and the parent-domain cookies that must never reach a preview.
#![allow(unused_variables)]

use std::collections::HashSet;

use crate::state::AppState;

/// Cookies of the parent domain (Cloudflare, analytics, …) that a preview never sees.
pub const PARENT_DOMAIN_COOKIES: &[&str] = &[
    "kh_locale", "kh_ref", "kh_ref_sub", "kmerhosting_auth_hint", "CookieConsent", "forum_session", "_gid",
    "sb-*", "__cf*", "cf_*", "_ga*", "dash*",
];
pub const KMERHOSTING_COOKIES: &[&str] = &["kh_*", "kmerhosting_*"];
/// Most cookie names remembered per preview (workspace and port).
pub const MAX_NAMES: usize = 200;

pub fn is_kmerhosting_cookie(name: &str) -> bool {
    todo!("port of workspace/cookies.ts:isKmerHostingCookie")
}

pub fn is_parent_domain_cookie(name: &str) -> bool {
    todo!("port of workspace/cookies.ts:isParentDomainCookie")
}

/// Cookie names the preview of `ws` on `port` has set.
pub fn known_names(app: &AppState, ws: &str, port: u16) -> HashSet<String> {
    todo!("port of workspace/cookies.ts:knownNames")
}

pub fn remember_names(app: &AppState, ws: &str, port: u16, names: &[String]) {
    todo!("port of workspace/cookies.ts:rememberNames")
}

/// Forgets a workspace's names; returns how many were removed.
pub fn forget_names(app: &AppState, ws: &str) -> usize {
    todo!("port of workspace/cookies.ts:forgetNames")
}

/// Forgets names of workspaces that no longer exist; returns how many were removed.
pub fn forget_orphan_names(app: &AppState) -> usize {
    todo!("port of workspace/cookies.ts:forgetOrphanNames")
}

/// The Cookie header to send to the preview: only the names it set itself. None: no Cookie header.
pub fn inbound_cookies(headers: &[&str], known: &HashSet<String>) -> Option<String> {
    todo!("port of workspace/cookies.ts:inboundCookies")
}

/// A Set-Cookie line from the preview, rewritten for the preview's own host name, and its cookie name.
/// None: the cookie is dropped.
pub fn outbound_cookie(line: &str) -> Option<(String, String)> {
    todo!("port of workspace/cookies.ts:outboundCookie")
}
