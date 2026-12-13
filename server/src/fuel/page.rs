//! Port of api/src/fuel/page.ts: the account page (balance, plans, top-ups, usage, orders, projects).
//!
//! Plain HTML (the frame is in layout.rs); every button is a form posted to this site (checked for its
//! Origin), and payments are approved on KmerHosting. Also the number and date formats the TS took from
//! `toLocaleString('en-US')`, `toFixed` and `toISOString`, shared with the rest of the fuel module.

use chrono::{TimeZone, Utc};

use super::kmerhosting::KhUser;
use super::layout::layout;
use super::ledger::{Account, Balances, Order, OrderKind, OrderStatus, UsageRow};
use super::plans::{Period, PlanId, Size, Tier, is_paid, plan, rank};
use crate::config::js_fmt;

#[derive(Debug, Clone, PartialEq)]
pub struct ViewProject {
    pub id: String,
    pub template: String,
    pub size: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct View {
    pub user: Option<KhUser>,
    pub account: Option<Account>,
    pub balance: Option<Balances>,
    /// The current period's allowance, in milli.
    pub allowance: Option<i64>,
    pub refill_at: Option<i64>,
    pub renewable: Option<bool>,
    /// (price in micros, fuel).
    pub topup: Option<(i64, i64)>,
    pub usage: Vec<UsageRow>,
    pub orders: Vec<Order>,
    pub projects: Vec<ViewProject>,
    pub sizes: Vec<&'static Size>,
    /// A plan picked on the pricing page, to confirm.
    pub confirm: Option<PlanId>,
    pub message: Option<String>,
}

// ---- Formats ----

/// page.ts's `esc`: `&`, `<`, `>`, `"` and `'` as numeric character references.
pub fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' | '<' | '>' | '"' | '\'' => out.push_str(&format!("&#{};", c as u32)),
            _ => out.push(c),
        }
    }
    out
}

/// Digits of a whole number with `,` between thousands (`toLocaleString('en-US')`).
pub fn group(n: i64) -> String {
    let digits = n.unsigned_abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 { format!("-{out}") } else { out }
}

/// `(milli / 1000).toLocaleString('en-US', { maximumFractionDigits: digits })` (digits at most 3): grouped,
/// rounded half away from zero, no trailing zeros.
pub fn milli_str(milli: i64, digits: u32) -> String {
    let digits = digits.min(3);
    let scale = 10i64.pow(3 - digits);
    let neg = milli < 0;
    let q = (milli.unsigned_abs() as i64 + scale / 2) / scale;
    let unit = 10i64.pow(digits);
    let (whole, frac) = (q / unit, q % unit);
    let mut s = group(whole);
    if frac != 0 {
        let f = format!("{frac:0width$}", width = digits as usize);
        s.push('.');
        s.push_str(f.trim_end_matches('0'));
    }
    if neg && q != 0 { format!("-{s}") } else { s }
}

/// `x.toFixed(digits)` (JavaScript's rounding: the nearer of the two candidates, the larger on a tie, on the
/// exact value of the double).
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() {
        return js_fmt(x);
    }
    // Rust prints the exact decimal expansion of a double when asked for enough digits.
    let exact = format!("{:.80}", x.abs());
    let (int, frac) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut dv: Vec<u8> = int.bytes().chain(frac.bytes().take(digits)).map(|b| b - b'0').collect();
    if frac.as_bytes().get(digits).is_some_and(|d| *d >= b'5') {
        let mut i = dv.len();
        loop {
            if i == 0 {
                dv.insert(0, 1);
                break;
            }
            i -= 1;
            if dv[i] == 9 {
                dv[i] = 0;
            } else {
                dv[i] += 1;
                break;
            }
        }
    }
    let int_len = dv.len() - digits;
    let mut s: String = dv[..int_len].iter().map(|d| (b'0' + d) as char).collect();
    if digits > 0 {
        s.push('.');
        s.extend(dv[int_len..].iter().map(|d| (b'0' + d) as char));
    }
    let zero = dv.iter().all(|d| *d == 0);
    if x < 0.0 && !zero { format!("-{s}") } else { s }
}

/// `$6`, `$2.50`: `(micros / 1e6).toFixed(2)` without a `.00` ending.
pub fn dollars(micros: i64) -> String {
    let s = to_fixed(micros as f64 / 1_000_000.0, 2);
    format!("${}", s.strip_suffix(".00").unwrap_or(&s))
}

fn utc(at: i64) -> chrono::DateTime<Utc> {
    Utc.timestamp_millis_opt(at).single().unwrap_or_default()
}

/// `new Date(at).toISOString().slice(0, 10)`.
pub fn day(at: i64) -> String {
    utc(at).format("%Y-%m-%d").to_string()
}

/// `2026-12-08 12:00 UTC`.
pub fn when(at: i64) -> String {
    utc(at).format("%Y-%m-%d %H:%M UTC").to_string()
}

/// `encodeURIComponent`.
pub fn uri_component(s: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}

fn number(milli: i64) -> String {
    milli_str(milli, 1)
}

fn label(s: OrderStatus) -> &'static str {
    match s {
        OrderStatus::Creating => "Being prepared",
        OrderStatus::Pending => "Waiting for your approval",
        OrderStatus::Paid => "Paid",
        OrderStatus::Cancelled => "Cancelled",
        OrderStatus::Expired => "Expired, not charged",
        OrderStatus::Failed => "Failed, not charged",
        OrderStatus::Review => "Needs a check by support",
    }
}

/// Memory or disk in MB as the plan cards show it: `512 MB`, `1 GB`.
fn mb_or_gb(mb: u32) -> String {
    if mb >= 1024 { format!("{} GB", js_fmt(mb as f64 / 1024.0)) } else { format!("{mb} MB") }
}

fn button(action: &str, label: &str, fields: &[(&str, &str)], kind: &str) -> String {
    let inputs: String = fields.iter().map(|(k, v)| format!(r#"<input type="hidden" name="{k}" value="{}">"#, esc(v))).collect();
    format!(r#"<form method="post" action="{action}">{inputs}<button class="{kind}">{}</button></form>"#, esc(label))
}

fn allowance_text(id: PlanId, short: bool) -> String {
    let p = plan(id);
    match (p.period, short) {
        (Period::Day, false) => format!("{} Compute Fuel per day", p.allowance),
        (Period::Day, true) => format!("{} per day", p.allowance),
        (Period::Month, false) => format!("{} Compute Fuel per month", group(p.allowance as i64)),
        (Period::Month, true) => format!("{} per month", group(p.allowance as i64)),
    }
}

fn price(id: PlanId) -> String {
    let p = plan(id);
    if p.price_micros > 0 { format!("{} <small>per month</small>", dollars(p.price_micros as i64)) } else { "$0".into() }
}

fn plan_card(id: PlanId, a: &Account, now: i64) -> String {
    let p = plan(id);
    let current = a.plan == Tier::from(id);
    let field = [("plan", id.as_str())];
    let action = if current {
        if a.next_plan.is_some() && is_paid(id) {
            button("/api/account/plan", &format!("Keep {}", p.name), &field, "btn btn-ghost")
        } else {
            r#"<p class="tag">Your plan</p>"#.to_string()
        }
    } else if a.next_plan == Some(id) {
        format!(r#"<p class="tag">From {}</p>"#, day(a.period_end.unwrap_or(now)))
    } else if id == PlanId::R1 {
        if a.plan == Tier::Anon {
            String::new()
        } else {
            button("/api/account/plan", "Go back to Runverse 1 at the end of the month", &field, "btn btn-ghost")
        }
    } else if a.plan == Tier::R1 || rank(id) > rank(a.plan) || a.period_end.is_some_and(|end| now >= end) {
        button("/api/account/plan", &format!("Choose {}", p.name), &field, "btn")
    } else {
        button("/api/account/plan", &format!("Switch to {} at renewal", p.name), &field, "btn btn-ghost")
    };
    let idle = if p.idle_minutes >= 60 { format!("{} h", js_fmt(p.idle_minutes as f64 / 60.0)) } else { format!("{} min", p.idle_minutes) };
    format!(
        r#"<article class="plan{current}">
<h3>{name}</h3><p class="price">{price}</p><p class="allow">{allowance}</p>
<ul><li>Projects up to {cpus} vCPU, {mem} GB</li><li>{disk} GB disk per project</li>
<li>{kept} kept, {running} running at once</li><li>Sleeps after {idle} idle</li>
<li>Per database {dbmem} memory, {dbdisk} disk</li>{topups}</ul>
<div class="plan-end">{action}</div></article>"#,
        current = if current { " current" } else { "" },
        name = p.name,
        price = price(id),
        allowance = allowance_text(id, false),
        cpus = p.max_cpus,
        mem = js_fmt(p.max_memory_mb as f64 / 1024.0),
        disk = js_fmt(p.disk_mb as f64 / 1024.0),
        kept = p.kept,
        running = p.running,
        dbmem = mb_or_gb(p.db_memory_mb),
        dbdisk = mb_or_gb(p.db_disk_mb),
        topups = if p.topups { "<li>Top-ups when the tank is empty</li>" } else { "" },
    )
}

const PLAN_IDS: [PlanId; 3] = [PlanId::R1, PlanId::R2, PlanId::R3];

/// The page's HTML.
pub fn page(view: &View) -> String {
    page_at(view, crate::config::now_ms())
}

fn status_line(a: &Account, now: i64) -> String {
    let p = plan(a.plan);
    let end = a.period_end.unwrap_or(0);
    if a.plan == Tier::Anon {
        format!("Anonymous demo: {} Compute Fuel per day for your address, no sign-in. Refills at 00:00 UTC.", p.allowance)
    } else if a.plan == Tier::R1 {
        format!("{} Compute Fuel per day, refilled at 00:00 UTC.", p.allowance)
    } else if a.period_end.is_some_and(|e| now >= e) {
        format!(
            "Your month ended on {}. Renew before {} to keep {}; until then there is no monthly fuel, and bought fuel still works. After that, your account goes back to Runverse 1.",
            day(end),
            day(end + 3 * 86_400_000),
            p.name
        )
    } else if let Some(prepaid) = a.prepaid_plan {
        format!("Paid until {}. The next month of {} is paid too.", day(end), plan(prepaid).name)
    } else if a.next_plan == Some(PlanId::R1) {
        format!("Paid until {}, then Runverse 1.", day(end))
    } else if let Some(next) = a.next_plan {
        format!("Paid until {}. Renews as {} ({}) when you approve the payment.", day(end), plan(next).name, dollars(plan(next).price_micros as i64))
    } else {
        format!("Paid until {}. Renewal opens 7 days before: you approve each month's payment on KmerHosting.", day(end))
    }
}

fn summary(view: &View, a: &Account, b: &Balances, now: i64) -> String {
    let user = view.user.as_ref();
    let p = plan(a.plan);
    let signed = match user {
        Some(u) => format!("Signed in as {}", esc(if u.email.is_empty() { &u.id } else { &u.email })),
        None => "Not signed in".into(),
    };
    let refills = match view.refill_at {
        Some(at) if at != 0 && p.period == Period::Day => format!(", refills {}", when(at)),
        _ => String::new(),
    };
    let period_label = if p.period == Period::Day { "Today's allowance" } else { "This month's allowance" };
    let bought = if a.plan != Tier::Anon {
        format!(r#"<div><p class="big">{}</p><p class="muted">Bought fuel (never expires)</p></div>"#, number(b.bought))
    } else {
        String::new()
    };
    let empty =
        if b.total <= 0 { r#"<p class="alert">The tank is empty: projects are stopped and runs are paused. Files are kept.</p>"# } else { "" };
    let renew = if view.renewable == Some(true) {
        let target = match a.next_plan {
            Some(n) if is_paid(n) => n,
            _ => a.plan.plan().unwrap_or(PlanId::R1),
        };
        let text = format!("Renew {}: {} for a month", plan(target).name, dollars(plan(target).price_micros as i64));
        button("/api/account/renew", &text, &[], "btn")
    } else {
        String::new()
    };
    let topup = match (user, p.topups, view.topup) {
        (Some(_), true, Some((price, fuel))) => button("/api/fuel/topups", &format!("Buy {} fuel for {}", group(fuel), dollars(price)), &[], "btn"),
        _ => String::new(),
    };
    let sign_in = if user.is_some() { "" } else { r#"<a class="btn" href="/api/fuel/login">Sign in with KmerHosting</a>"# };
    let small = if user.is_some() {
        r#"<p class="muted small">Payments are approved by you on KmerHosting, one at a time. Nothing is ever charged automatically.</p>"#.to_string()
    } else {
        format!(
            r#"<p class="muted small">Signing in gives you Runverse 1 for free: {} Compute Fuel per day, your projects in every browser, and paid plans when you need more.</p>"#,
            plan(Tier::R1).allowance
        )
    };
    format!(
        r#"<section class="card">
<p class="muted">{signed}</p>
<h2>{name}</h2>
<p>{status}</p>
<div class="meters">
<div><p class="big">{total}</p><p class="muted">Compute Fuel left</p></div>
<div><p class="big">{allowance}<span> / {period}</span></p><p class="muted">{period_label}{refills}</p></div>
{bought}
</div>
{empty}
<div class="actions">
{renew}
{topup}
{sign_in}
</div>
{small}
</section>"#,
        name = p.name,
        status = status_line(a, now),
        total = number(b.total),
        allowance = number(b.allowance),
        period = number(view.allowance.unwrap_or(0)),
    )
}

fn projects_table(view: &View) -> String {
    if view.projects.is_empty() {
        return r#"<p class="muted">Projects you make in the editor while signed in show up here, in any browser.</p>"#.to_string();
    }
    let rows: String = view
        .projects
        .iter()
        .map(|p| {
            let options: String = view
                .sizes
                .iter()
                .map(|s| format!(r#"<option value="{}"{}>{}</option>"#, s.id, if s.id == p.size { " selected" } else { "" }, s.label))
                .collect();
            format!(
                r#"<tr>
<td data-label="Project"><a class="mono" href="/s/{id}">{id}</a></td><td data-label="Template">{template}</td>
<td data-label="Size"><form method="post" action="/api/account/projects/{id}/size" class="inline"><select name="size" aria-label="Size of {id}">{options}</select><button class="btn btn-ghost btn-small">Save</button></form></td>
<td data-label="Link works until">{until}</td></tr>"#,
                id = p.id,
                template = esc(&p.template),
                until = day(p.expires_at),
            )
        })
        .collect();
    format!(
        r#"<table class="rates"><thead><tr><th>Project</th><th>Template</th><th>Size</th><th>Link works until</th></tr></thead><tbody>{rows}</tbody></table>
<p class="muted small">A bigger size burns more fuel while the project is awake (20 per GB per hour). A new size applies the next time the project starts.</p>"#
    )
}

fn usage_table(view: &View) -> String {
    if view.usage.is_empty() {
        return r#"<p class="muted">Nothing used yet.</p>"#.to_string();
    }
    let rows: String = view
        .usage
        .iter()
        .map(|r| {
            let what = if r.ws == "runs" { "Snippet runs".to_string() } else { format!("Project {}", esc(&r.ws)) };
            format!(
                r#"<tr>
<td data-label="Day (UTC)">{}</td><td data-label="What">{what}</td><td data-label="vCPU-min">{}</td><td data-label="GB-hours">{}</td><td data-label="MB sent">{}</td><td data-label="Fuel">{}</td></tr>"#,
                r.day,
                to_fixed(r.cpu_ms as f64 / 60_000.0, 1),
                to_fixed(r.mem_mb_ms as f64 / 1024.0 / 3_600_000.0, 2),
                to_fixed(r.egress_bytes as f64 / 1e6, 1),
                number(r.fuel_milli),
            )
        })
        .collect();
    let total: i64 = view.usage.iter().map(|r| r.fuel_milli).sum();
    format!(
        r#"<table class="rates"><thead><tr><th>Day (UTC)</th><th>What</th><th>vCPU-min</th><th>GB-hours</th><th>MB sent</th><th>Fuel</th></tr></thead><tbody>{rows}
<tr class="sum"><td colspan="5">Total</td><td data-label="Fuel">{}</td></tr></tbody></table>"#,
        number(total)
    )
}

fn orders_table(view: &View) -> String {
    let rows: String = view
        .orders
        .iter()
        .map(|o| {
            let what = match (o.kind, o.plan) {
                (OrderKind::Plan, Some(pl)) => format!("{}, one month", plan(pl).name),
                _ => format!("{} Compute Fuel", number(o.fuel_milli)),
            };
            let status = match (&o.approval_url, o.status) {
                (Some(url), OrderStatus::Pending) if !url.is_empty() => format!(r#"<a href="{}">{}</a>"#, esc(url), label(OrderStatus::Pending)),
                _ => label(o.status).to_string(),
            };
            format!(
                r#"<tr>
<td data-label="Date (UTC)">{}</td><td data-label="What">{what}</td><td data-label="Price">{}</td>
<td data-label="Status">{status}</td></tr>"#,
                when(o.created_at),
                dollars(o.price_micros),
            )
        })
        .collect();
    format!(
        r#"<h2 class="section">Payments</h2><table class="rates"><thead><tr><th>Date (UTC)</th><th>What</th><th>Price</th><th>Status</th></tr></thead><tbody>{rows}</tbody></table>"#
    )
}

fn page_at(view: &View, now: i64) -> String {
    let mut parts: Vec<String> = Vec::new();
    let user = view.user.as_ref();

    if let (Some(a), Some(b)) = (&view.account, &view.balance) {
        parts.push(summary(view, a, b, now));

        if let (Some(confirm), Some(_)) = (view.confirm, user)
            && Tier::from(confirm) != a.plan
        {
            let cp = plan(confirm);
            let (text, label) = if cp.price_micros > 0 {
                (
                    format!(
                        "{} for one month, approved by you on KmerHosting. The month starts when the payment is approved, with {} Compute Fuel.",
                        dollars(cp.price_micros as i64),
                        group(cp.allowance as i64)
                    ),
                    format!("Continue to KmerHosting to pay {}", dollars(cp.price_micros as i64)),
                )
            } else {
                ("Your paid plan ends at the end of its month.".to_string(), "Go back to Runverse 1".to_string())
            };
            parts.push(format!(
                "<section class=\"card confirm\"><h2>Choose {}?</h2>\n<p>{text}</p>\n{}</section>",
                cp.name,
                button("/api/account/plan", &label, &[("plan", confirm.as_str())], "btn")
            ));
        }

        if user.is_some() {
            let cards: String = PLAN_IDS.iter().map(|id| plan_card(*id, a, now)).collect();
            let topups = match view.topup {
                Some((price, fuel)) => format!("{} for {} Compute Fuel", dollars(price), group(fuel)),
                None => "fuel packs".into(),
            };
            parts.push(format!(
                r#"<h2 class="section">Plans</h2><div class="plans">{cards}</div>
<details class="rules"><summary>How changing plans works</summary><ul>
<li><b>Upgrade</b> (Runverse 1 to 2 or 3, or 2 to 3): you pay the full monthly price now. A new month starts when the payment is approved, with the full monthly fuel at once. What is left of the old plan's allowance is replaced; bought fuel stays.</li>
<li><b>Downgrade</b> (3 to 2, or back to Runverse 1): your plan stays until the end of the month you paid for. There is no refund for the rest of the month. You can undo it until then.</li>
<li><b>Renewal</b>: there is no automatic charge. From 7 days before the end of the month, a Renew button asks KmerHosting for the next month's payment, which you approve there. If it is not paid within 3 days after the month ends, the account goes back to Runverse 1. Projects and files are kept; above the new limits, projects cannot start until you delete some or upgrade again.</li>
<li><b>Top-ups</b> (Runverse 2 and 3): {topups}, used after the monthly allowance. Bought fuel never expires and stays with you on any plan.</li>
</ul></details>"#
            ));
            parts.push(format!(r#"<h2 class="section">Projects</h2>{}"#, projects_table(view)));
            parts.push(format!(
                r#"<h2 class="section">Usage, last 7 days</h2>{}
<p class="formula">Compute Fuel = vCPU-minutes used + 20 &times; GB-hours of memory reserved + 50 &times; GB sent to the internet. Measured every minute.</p>"#,
                usage_table(view)
            ));
            if !view.orders.is_empty() {
                parts.push(orders_table(view));
            }
            parts.push(format!(r#"<div class="signout">{}</div>"#, button("/api/account/logout", "Sign out", &[], "btn btn-ghost btn-small")));
        } else {
            let cards: String = PLAN_IDS
                .iter()
                .map(|id| {
                    let p = plan(*id);
                    let next = if *id == PlanId::R1 { "/api/account".to_string() } else { format!("/api/account?plan={}", id.as_str()) };
                    format!(
                        r#"<article class="plan"><h3>{name}</h3><p class="price">{price}</p>
<p class="allow">{allowance}</p>
<div class="plan-end"><a class="btn{ghost}" href="/api/fuel/login?next={next}">{label}</a></div></article>"#,
                        name = p.name,
                        price = price(*id),
                        allowance = allowance_text(*id, true),
                        ghost = if *id == PlanId::R1 { "" } else { " btn-ghost" },
                        next = uri_component(&next),
                        label = if *id == PlanId::R1 { "Start free".to_string() } else { format!("Choose {}", p.name) },
                    )
                })
                .collect();
            parts.push(format!(r#"<h2 class="section">Plans</h2><div class="plans">{cards}</div>"#));
        }
    } else {
        // No account to show: a refused or failed request, with its message above.
        parts.push(r#"<p><a class="btn" href="/api/account">Back to your account</a></p>"#.to_string());
    }

    let notice = match &view.message {
        Some(m) => format!(r#"<p class="notice" role="alert">{}</p>"#, esc(m)),
        None => String::new(),
    };
    layout("Your account - Runverse", &format!("<h1>Your account</h1>\n{notice}\n{}", parts.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(tier: Tier) -> Account {
        Account {
            id: "11111111-1111-4111-8111-111111111111".into(),
            email: "a@example.com".into(),
            plan: tier,
            period_start: None,
            period_end: None,
            next_plan: None,
            prepaid_plan: None,
            allowance_key: None,
            empty_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn formats() {
        assert_eq!(esc(r#"<a href="x">'&'</a>"#), "&#60;a href=&#34;x&#34;&#62;&#39;&#38;&#39;&#60;/a&#62;");
        assert_eq!(group(9000), "9,000");
        assert_eq!(group(1_234_567), "1,234,567");
        assert_eq!(group(45), "45");
        assert_eq!(milli_str(3_990_000, 1), "3,990");
        assert_eq!(milli_str(1250, 1), "1.3");
        assert_eq!(milli_str(1240, 1), "1.2");
        assert_eq!(milli_str(4_000_000, 3), "4,000");
        assert_eq!(milli_str(4_000_500, 3), "4,000.5");
        assert_eq!(milli_str(0, 1), "0");
        assert_eq!(to_fixed(0.5, 1), "0.5");
        assert_eq!(to_fixed(1.25, 1), "1.3");
        assert_eq!(to_fixed(1.005, 2), "1.00", "1.005 is a little less than that as a double");
        assert_eq!(to_fixed(9.96, 1), "10.0");
        assert_eq!(to_fixed(0.0, 2), "0.00");
        assert_eq!(dollars(6_000_000), "$6");
        assert_eq!(dollars(2_500_000), "$2.50");
        assert_eq!(day(1_765_195_200_000), "2025-12-08");
        assert_eq!(when(1_765_195_200_000), "2025-12-08 12:00 UTC");
        assert_eq!(uri_component("/api/account?plan=r2"), "%2Fapi%2Faccount%3Fplan%3Dr2");
    }

    #[test]
    fn anonymous_and_signed_in_pages() {
        let b = Balances { allowance: 20_000, bought: 0, total: 20_000 };
        let anon = View { account: Some(account(Tier::Anon)), balance: Some(b), allowance: Some(20_000), refill_at: Some(1), ..Default::default() };
        let html = page_at(&anon, 0);
        assert!(html.contains("Anonymous demo: 20 Compute Fuel per day"));
        assert!(html.contains("Sign in with KmerHosting"));
        assert!(html.contains(r#"href="/api/fuel/login?next=%2Fapi%2Faccount%3Fplan%3Dr2">Choose Runverse 2</a>"#));
        assert!(!html.contains("Bought fuel"));

        let mut a = account(Tier::R2);
        a.period_start = Some(0);
        a.period_end = Some(30 * 86_400_000);
        let b = Balances { allowance: 9_000_000, bought: 0, total: 9_000_000 };
        let user = KhUser { id: a.id.clone(), email: "<a>".into() };
        let view = View {
            user: Some(user),
            account: Some(a),
            balance: Some(b),
            allowance: Some(9_000_000),
            topup: Some((3_000_000, 4000)),
            message: Some("Saved & done".into()),
            ..Default::default()
        };
        let html = page_at(&view, 1000);
        assert!(html.contains("<h2>Runverse 2</h2>"));
        assert!(html.contains("9,000</p>"));
        assert!(html.contains("Signed in as &#60;a&#62;"));
        assert!(html.contains("Buy 4,000 fuel for $3"));
        assert!(html.contains(r#"<p class="notice" role="alert">Saved &#38; done</p>"#));
        assert!(html.contains("Go back to Runverse 1 at the end of the month"));
        assert!(html.contains("Choose Runverse 3"));
        assert!(html.contains("Per database 512 MB memory, 2 GB disk"));
        assert!(html.contains("Sleeps after 2 h idle"));

        let refused = page_at(&View { message: Some("No.".into()), ..Default::default() }, 0);
        assert!(refused.contains("Back to your account"));
    }
}
