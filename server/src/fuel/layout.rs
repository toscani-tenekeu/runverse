//! Port of api/src/fuel/layout.ts: the account pages' HTML frame, CSS, inline script and CSP.
#![allow(unused_variables)]

/// The pages' Content-Security-Policy. `form_target`: where a form may be redirected to (KmerHosting).
pub fn csp(form_target: &str) -> String {
    todo!("port of api/src/fuel/layout.ts:csp")
}

/// A whole page around `body`, which is trusted HTML: escape anything from outside before it gets here.
pub fn layout(title: &str, body: &str) -> String {
    todo!("port of api/src/fuel/layout.ts:layout")
}

/// HTML-escapes text.
pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}
