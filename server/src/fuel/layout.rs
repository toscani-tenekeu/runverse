//! Port of api/src/fuel/layout.ts: the account pages' HTML frame, CSS, inline script and CSP.
//!
//! The frame of every server-rendered page of the hosted plans: the landing page's fonts, colours, header,
//! buttons, cards and footer. The tokens and the shared rules are copies of landing/index.html (the API is
//! built on its own, without the landing page); a test keeps the colours and fonts the same.

use std::sync::LazyLock;

use base64::Engine as _;
use sha2::{Digest, Sha256};

const DARK: &str = r##"--bg:#060A12;--surface:#0C1320;--ink:#E6ECF5;--muted:#8A96AC;--line:#18212F;
  --accent-text:#F2B630;--btn-fill:#E6ECF5;color-scheme:dark;"##;

const CSS_TEMPLATE: &str = r##"
:root{
  --bg:#EDF0F4;
  --surface:#FFFFFF;
  --ink:#15233A;
  --muted:#55627A;
  --line:#CBD3DF;
  --accent:#F2B630;
  --accent-text:#8A5A00;
  --on-accent:#15233A;
  --btn-fill:#0B1220;
  --ed-bg:#0B1220;
  --ed-line:#1A2638;
  --ed-ink:#DCE4F2;
  --font:"Familjen Grotesk","Helvetica Neue",Arial,sans-serif;
  --mono:"JetBrains Mono",ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;
  --ease:cubic-bezier(.2,.8,.2,1);
  color-scheme:light;
}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){@@DARK@@}}
:root[data-theme="dark"]{@@DARK@@}

*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--ink);font-family:var(--font);font-size:1.0625rem;line-height:1.6;-webkit-font-smoothing:antialiased;overflow-x:clip}
a{color:inherit}
button{font:inherit}
svg{max-width:100%}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:4px}
.wrap{width:min(1200px,100% - 2*clamp(20px,4vw,48px));margin-inline:auto}
h1,h2,h3{font-weight:700;margin:0}

.logo{width:30px;height:30px;flex-shrink:0;overflow:visible}
.logo .arc{fill:none;stroke:var(--ink);stroke-width:4.2;stroke-linecap:round}
.logo .play{fill:var(--ink);stroke:var(--ink);stroke-width:1.6;stroke-linejoin:round}
.logo .planet{fill:var(--accent)}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;font-weight:700;font-size:1.4rem;letter-spacing:-.03em}

.nav{position:relative;z-index:50;border-bottom:1px solid var(--line)}
.nav-inner{display:flex;align-items:center;gap:28px;height:72px}
.links{display:flex;gap:28px;margin-left:auto}
.links a{text-decoration:none;color:var(--muted);font-size:.95rem;transition:color .2s}
.links a:hover{color:var(--ink)}
.nav-actions{display:flex;align-items:center;gap:10px}
.icon-btn{position:relative;width:42px;height:42px;border-radius:10px;border:0;cursor:pointer;flex-shrink:0;background:transparent;color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--line);display:grid;place-items:center;transition:box-shadow .2s}
.icon-btn:hover{box-shadow:inset 0 0 0 1.5px var(--ink)}
.icon-btn svg{width:20px;height:20px}
.theme-toggle .sun{display:none}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .theme-toggle .sun{display:block}:root:not([data-theme="light"]) .theme-toggle .moon{display:none}}
:root[data-theme="dark"] .theme-toggle .sun{display:block}
:root[data-theme="dark"] .theme-toggle .moon{display:none}
.menu{display:none}
.menu summary{list-style:none}
.menu summary::-webkit-details-marker{display:none}
.menu nav{position:absolute;left:0;right:0;top:72px;display:flex;flex-direction:column;gap:4px;padding:8px clamp(20px,4vw,48px) 24px;background:var(--bg);border-bottom:1px solid var(--line)}
.menu nav a{padding:14px 4px;border-bottom:1px solid var(--line);text-decoration:none;font-size:1.15rem;font-weight:500}
.menu nav a.btn{margin-top:16px;justify-content:center;border-bottom:0;font-size:1rem}
@media (max-width:1024px){.links{display:none}.nav-actions{margin-left:auto}.menu{display:block}}
@media (max-width:560px){.nav-actions>.btn,.nav-actions>a.icon-btn{display:none}}

.btn{position:relative;isolation:isolate;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;gap:10px;padding:14px 22px;border-radius:10px;border:0;cursor:pointer;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:600;line-height:1.35;text-align:center;text-decoration:none;transition:color .35s var(--ease)}
.btn::before{content:"";position:absolute;inset:0;background:var(--btn-fill);transform:translateY(101%);transition:transform .45s var(--ease);z-index:-1}
.btn:hover{color:var(--bg)}
.btn:hover::before{transform:translateY(0)}
.btn-small{padding:11px 16px;font-size:.92rem}
.btn-ghost{background:transparent;color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--line)}

main{flex:1;padding:clamp(40px,7vh,72px) 0 0}
main h1{font-size:clamp(2rem,4.2vw,3.5rem);line-height:1.02;letter-spacing:-.03em;margin:0 0 28px}
main h2{font-size:clamp(1.5rem,2.6vw,2rem);letter-spacing:-.025em;line-height:1.15}
h2.section{margin:clamp(48px,8vh,72px) 0 20px}
p{margin:12px 0}
.muted{color:var(--muted)}
.small{font-size:.92rem;max-width:52em}
form{margin:0}
.notice{margin:0 0 24px;padding:14px 18px;border-radius:12px;box-shadow:inset 0 0 0 1.5px var(--accent);font-weight:500}
.card{background:var(--surface);box-shadow:inset 0 0 0 1.5px var(--line);border-radius:16px;padding:clamp(22px,3vw,32px);margin-bottom:16px}
.card>:first-child{margin-top:0}
.card>:last-child{margin-bottom:0}
.confirm{box-shadow:inset 0 0 0 2px var(--accent)}
.confirm h2{margin-bottom:12px}
.meters{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px 40px;margin:20px 0;padding:18px 0;border-block:1px solid var(--line)}
.meters p{margin:0}
.big{font-size:2.8rem;font-weight:700;letter-spacing:-.04em;line-height:1.1}
.big span{font-size:.95rem;font-weight:500;letter-spacing:0;color:var(--muted)}
.meters .muted{font-size:.92rem}
.alert{color:var(--accent-text);font-weight:700}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin:20px 0 12px}
.actions:empty{display:none}

.plans{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.plan{display:flex;flex-direction:column;padding:26px 22px;border-radius:16px;background:var(--surface);box-shadow:inset 0 0 0 1.5px var(--line)}
.plan.current{box-shadow:inset 0 0 0 2px var(--accent)}
.plan h3{font-size:1.2rem;letter-spacing:-.02em}
.price{margin:14px 0 0;font-size:2.8rem;font-weight:700;letter-spacing:-.04em;line-height:1.1}
.price small{font-size:.95rem;font-weight:500;letter-spacing:0;color:var(--muted)}
.allow{margin:14px 0 0;padding:12px 0;border-block:1px solid var(--line);font-weight:600;line-height:1.35}
.plan ul{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:8px;font-size:.95rem;color:var(--muted)}
.plan-end{margin-top:auto;padding-top:22px;display:grid;text-align:center}
.plan-end:empty{display:none}
.plan-end .btn{width:100%}
.tag{margin:0;padding:12px;border-radius:10px;border:1.5px dashed var(--line);color:var(--accent-text);font-weight:600;font-size:.95rem}
@media (max-width:900px){.plans{grid-template-columns:1fr}}

.rules{margin-top:16px;color:var(--muted)}
.rules summary{display:inline-block;cursor:pointer;color:var(--ink);font-weight:600;padding:6px 10px;margin-left:-10px;border-radius:8px}
.rules summary:hover{background:color-mix(in srgb,var(--accent) 12%,transparent)}
.rules ul{padding-left:1.2em;max-width:60em}
.rules li{margin:8px 0}
.rules b{color:var(--ink);font-weight:600}

.rates{width:100%;border-collapse:collapse;text-align:left;font-size:.95rem}
.rates th,.rates td{padding:12px 14px 12px 0;border-bottom:1px solid var(--line);vertical-align:middle;text-align:left}
.rates th{font-weight:600}
.rates td{color:var(--muted)}
.rates td:first-child{color:var(--ink)}
.rates tr.sum td{color:var(--ink);font-weight:700}
.rates a{color:var(--accent-text);font-weight:600}
.mono{font-family:var(--mono);font-size:.9em}
.inline{display:flex;gap:8px;align-items:center}
select{font:inherit;font-size:.92rem;padding:9px 10px;border-radius:10px;border:1.5px solid var(--line);background:var(--surface);color:var(--ink);min-width:0}
.formula{margin:20px 0 0;padding:18px 20px;border-radius:14px;background:var(--ed-bg);color:var(--ed-ink);font:500 .9rem/1.9 var(--mono);box-shadow:0 0 0 1px var(--ed-line)}
.signout{display:flex;justify-content:flex-start;margin-top:clamp(40px,7vh,64px)}
@media (max-width:640px){
  .rates thead{display:none}
  .rates,.rates tbody,.rates tr,.rates td{display:block}
  .rates tr{padding:12px 0;border-bottom:1px solid var(--line)}
  .rates tr:first-child{border-top:1px solid var(--line)}
  .rates td{display:flex;justify-content:space-between;align-items:center;gap:16px;border:0;padding:3px 0;text-align:right}
  .rates td::before{content:attr(data-label);color:var(--muted);font-weight:400;text-align:left}
  .rates tr.sum td:first-child::before{content:none}
}

footer{margin-top:clamp(88px,14vh,160px);border-top:1px solid var(--line);overflow:hidden}
.foot-grid{display:grid;grid-template-columns:1.6fr 1fr 1fr;gap:40px;padding:64px 0 48px}
.foot-grid p{color:var(--muted);max-width:22em;margin:14px 0 0}
.foot-grid h3{font-size:.95rem;font-weight:600;margin-bottom:14px}
.foot-grid ul{list-style:none;padding:0;margin:0;display:grid;gap:8px;justify-items:start}
.foot-grid ul a{color:var(--muted);text-decoration:none;transition:color .2s}
.foot-grid ul a:hover{color:var(--ink)}
.foot-bottom{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 24px;padding:20px 0;border-top:1px solid var(--line);font-size:.9rem;color:var(--muted)}
.foot-mark{display:flex;align-items:center;gap:.06em;font-weight:700;font-size:clamp(4.2rem,18vw,17rem);letter-spacing:-.065em;line-height:.9;margin:32px 0 0;padding-bottom:clamp(40px,7vh,80px);white-space:nowrap}
.foot-mark .logo{width:.72em;height:.72em}
@media (max-width:860px){.foot-grid{grid-template-columns:1fr 1fr}.foot-grid>div:first-child{grid-column:1 / -1}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:.01ms!important}}
"##;

/// The only script: the theme saved by the landing page and the editor, and the button that switches it.
/// The Content-Security-Policy allows this exact text and nothing else.
const SCRIPT: &str = r##"(function(){var r=document.documentElement,k='rv-theme';
try{var t=localStorage.getItem(k);if(t==='light'||t==='dark')r.dataset.theme=t}catch(e){}
document.addEventListener('click',function(e){if(!e.target.closest('.theme-toggle'))return;
var d=r.dataset.theme?r.dataset.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches;
var n=d?'light':'dark';r.dataset.theme=n;try{localStorage.setItem(k,n)}catch(x){}})})();"##;

const LOGO: &str = r##"<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><path class="arc" d="M23.8 8.2A11 11 0 1 0 23.8 23.8"/><path class="play" d="M13.2 11.2 21 16l-7.8 4.8z"/><circle class="planet" cx="27.5" cy="16" r="3.2"/></svg>"##;
const REPO: &str = "https://github.com/toscani-tenekeu/runverse";
const SECTIONS: [(&str, &str); 5] =
    [("languages", "Languages"), ("projects", "Projects"), ("databases", "Databases"), ("self-host", "Self-host"), ("pricing", "Pricing")];

const HEADER_TEMPLATE: &str = r##"<header class="nav"><div class="wrap nav-inner">
@@BRAND@@
<nav class="links" aria-label="Main navigation">@@SECTIONS@@</nav>
<div class="nav-actions">
<button class="icon-btn theme-toggle" type="button" aria-label="Switch theme"><svg class="moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg><svg class="sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/></svg></button>
<a class="icon-btn" href="@@REPO@@" target="_blank" rel="noopener noreferrer" aria-label="Source code on GitHub" title="Source code on GitHub"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.53-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5z"/></svg></a>
<a class="btn btn-small" href="/editor">Open editor</a>
<details class="menu"><summary class="icon-btn" aria-label="Menu"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg></summary>
<nav aria-label="Mobile navigation">@@SECTIONS@@<a href="@@REPO@@" target="_blank" rel="noopener noreferrer">GitHub</a><a class="btn" href="/editor">Open editor</a></nav></details>
</div></div></header>"##;

const FOOTER_TEMPLATE: &str = r##"<footer><div class="wrap">
<div class="foot-grid">
<div>@@BRAND@@<p>An open-source code editor in your browser, for quick programs and real projects. You can host it yourself, free of charge.</p></div>
<div><h3>Product</h3><ul><li><a href="/editor">Editor</a></li>@@FOOTSECTIONS@@</ul></div>
<div><h3>Project</h3><ul><li><a href="@@REPO@@">GitHub</a></li><li><a href="@@REPO@@/issues/new">Report a bug</a></li><li><a href="@@REPO@@/blob/main/CONTRIBUTING.md">Contribute</a></li></ul></div>
</div>
<div class="foot-bottom"><span>&copy; 2026 Runverse. Open-source software.</span><span>No ads, no tracking.</span><span>Support: <a href="mailto:team.runverse@kmerhosting.com">team.runverse@kmerhosting.com</a></span><span>Hosted by <a href="https://kmerhosting.com" target="_blank" rel="noopener noreferrer">KmerHosting</a></span></div>
<div class="foot-mark" aria-hidden="true">@@LOGO@@<span>runverse</span></div>
</div></footer>"##;

const LAYOUT_TEMPLATE: &str = r##"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>@@TITLE@@</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<meta name="theme-color" content="#EDF0F4" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#060A12" media="(prefers-color-scheme: dark)">
<script data-cfasync="false">@@SCRIPT@@</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Familjen+Grotesk:wght@400;500;600;700&amp;family=JetBrains+Mono:wght@400;500&amp;display=swap" rel="stylesheet">
<style>@@CSS@@</style></head><body>
<!--email_off-->
@@HEADER@@
<main><div class="wrap">
@@BODY@@
</div></main>
@@FOOTER@@
<!--/email_off-->
</body></html>"##;

static SCRIPT_HASH: LazyLock<String> =
    LazyLock::new(|| format!("'sha256-{}'", base64::engine::general_purpose::STANDARD.encode(Sha256::digest(SCRIPT.as_bytes()))));

/// The page around a body, split at the title and the body: (before the title, between, after the body).
static FRAME: LazyLock<(String, String, String)> = LazyLock::new(|| {
    let brand = format!(r#"<a class="brand" href="/" aria-label="Runverse home">{LOGO}<span>runverse</span></a>"#);
    let sections: String = SECTIONS.iter().map(|(id, label)| format!(r#"<a href="/#{id}">{label}</a>"#)).collect();
    let foot_sections: String = SECTIONS.iter().map(|(id, label)| format!(r#"<li><a href="/#{id}">{label}</a></li>"#)).collect();
    let header = HEADER_TEMPLATE.replace("@@BRAND@@", &brand).replace("@@SECTIONS@@", &sections).replace("@@REPO@@", REPO);
    let footer = FOOTER_TEMPLATE
        .replace("@@BRAND@@", &brand)
        .replace("@@FOOTSECTIONS@@", &foot_sections)
        .replace("@@REPO@@", REPO)
        .replace("@@LOGO@@", LOGO);
    let css = CSS_TEMPLATE.replace("@@DARK@@", DARK);
    let page = LAYOUT_TEMPLATE
        .replace("@@SCRIPT@@", SCRIPT)
        .replace("@@CSS@@", &css)
        .replace("@@HEADER@@", &header)
        .replace("@@FOOTER@@", &footer);
    let (head, rest) = page.split_once("@@TITLE@@").expect("the layout has a title");
    let (middle, tail) = rest.split_once("@@BODY@@").expect("the layout has a body");
    (head.to_string(), middle.to_string(), tail.to_string())
});

/// The pages' Content-Security-Policy. `form_target`: where a form may be redirected to (KmerHosting).
pub fn csp(form_target: &str) -> String {
    format!(
        "default-src 'none'; script-src {}; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' {form_target}",
        *SCRIPT_HASH
    )
}

/// A whole page around `body`, which is trusted HTML: escape anything from outside before it gets here.
/// The title goes in as it is, like the TS template (callers pass fixed text).
pub fn layout(title: &str, body: &str) -> String {
    let (head, middle, tail) = &*FRAME;
    format!("{head}{title}{middle}{body}{tail}")
}

/// HTML-escapes text.
pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_script_matching_the_policy() {
        let page = layout("T", "<p>x</p>");
        assert!(page.starts_with("<!doctype html>\n<html lang=\"en\">"));
        assert!(page.contains("<title>T</title>"));
        assert!(page.contains("<main><div class=\"wrap\">\n<p>x</p>\n</div></main>"));
        assert!(!page.contains("@@"));
        assert_eq!(page.matches("<script").count(), 1);
        let open = "<script data-cfasync=\"false\">";
        let start = page.find(open).unwrap() + open.len();
        let end = page[start..].find("</script>").unwrap() + start;
        let hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(&page.as_bytes()[start..end]));
        assert!(csp("https://dash.kmerhosting.com").contains(&format!("script-src 'sha256-{hash}';")));
        assert!(csp("https://dash.kmerhosting.com").ends_with("form-action 'self' https://dash.kmerhosting.com"));
        assert!(page.contains(r#"<li><a href="/#pricing">Pricing</a></li>"#));
        assert!(page.contains(r#"<a href="/#pricing">Pricing</a></nav>"#));
    }

    #[test]
    fn same_tokens_as_the_landing_page() {
        let landing = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../landing/index.html"));
        let Ok(landing) = landing else { return };
        let tokens = |css: &str| -> Vec<String> {
            let start = css.find(":root{").unwrap();
            let end = css[start..].find('}').unwrap() + start;
            let re = regex::Regex::new(r"--[a-z-]+:[^;]+").unwrap();
            re.find_iter(&css[start..end]).map(|m| m.as_str().to_string()).collect()
        };
        let page = layout("T", "");
        let own = tokens(&page);
        let theirs = tokens(&landing);
        assert!(own.len() > 10);
        for t in &own {
            assert!(theirs.contains(t), "{t} is not the landing page's");
        }
    }
}
