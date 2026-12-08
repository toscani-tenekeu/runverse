import { MILLI, type Account, type Order, type UsageRow } from './ledger.js';
import { PLANS, isPaid, rank, type PlanId, type Size } from './plans.js';

// The account page: plan, Compute Fuel, usage, projects and payments. Plain HTML without scripts; every
// button is a form posted to this site (checked for its Origin), and payments are approved on KmerHosting.

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const number = (milli: number) => (milli / MILLI).toLocaleString('en-US', { maximumFractionDigits: 1 });
const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2).replace(/\.00$/, '')}`;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

const LABEL: Record<Order['status'], string> = {
  creating: 'Being prepared', pending: 'Waiting for your approval', paid: 'Paid', cancelled: 'Cancelled',
  expired: 'Expired, not charged', failed: 'Failed, not charged', review: 'Needs a check by support',
};

export interface View {
  user?: { id: string; email: string };
  account?: Account;
  balance?: { allowance: number; bought: number; total: number };
  /** The current period's allowance, in milli. */
  allowance?: number;
  refillAt?: number | null;
  renewable?: boolean;
  topup?: { priceMicros: number; fuel: number };
  usage?: UsageRow[];
  orders?: Order[];
  projects?: { id: string; template: string; size: string; expiresAt: number }[];
  sizes?: Size[];
  /** A plan picked on the pricing page, to confirm. */
  confirm?: PlanId;
  message?: string;
}

const button = (action: string, label: string, fields: Record<string, string> = {}, kind = 'button') =>
  `<form method="post" action="${action}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('')}<button class="${kind}">${esc(label)}</button></form>`;

function planCard(id: PlanId, a: Account, now: number): string {
  const p = PLANS[id];
  const current = a.plan === id;
  const price = p.priceMicros ? `${dollars(p.priceMicros)} <small>per month</small>` : '$0';
  const allowance = p.period === 'day' ? `${p.allowance} Compute Fuel per day` : `${p.allowance.toLocaleString('en-US')} Compute Fuel per month`;
  let action = '';
  if (current) {
    action = a.next_plan && isPaid(id) ? button('/api/account/plan', `Keep ${p.name}`, { plan: id }, 'button ghost') : '<p class="tag">Your plan</p>';
  } else if (a.next_plan === id) {
    action = `<p class="tag">From ${day(a.period_end ?? now)}</p>`;
  } else if (id === 'r1') {
    action = a.plan === 'anon' ? '' : button('/api/account/plan', 'Go back to Runverse 1 at the end of the month', { plan: id }, 'button ghost');
  } else if (a.plan === 'r1' || rank(id) > rank(a.plan) || (a.period_end !== null && now >= a.period_end)) {
    action = button('/api/account/plan', `Choose ${p.name}`, { plan: id });
  } else {
    action = button('/api/account/plan', `Switch to ${p.name} at renewal`, { plan: id }, 'button ghost');
  }
  return `<article class="plan${current ? ' current' : ''}">
<h3>${p.name}</h3><p class="price">${price}</p><p class="allow">${allowance}</p>
<ul><li>Projects up to ${p.maxCpus} vCPU, ${p.maxMemoryMb / 1024} GB</li><li>${p.diskMb / 1024} GB disk per project</li>
<li>${p.kept} kept, ${p.running} running at once</li><li>Sleeps after ${p.idleMinutes >= 60 ? `${p.idleMinutes / 60} h` : `${p.idleMinutes} min`} idle</li>
<li>Per database ${p.dbMemoryMb >= 1024 ? `${p.dbMemoryMb / 1024} GB` : `${p.dbMemoryMb} MB`} memory, ${p.dbDiskMb >= 1024 ? `${p.dbDiskMb / 1024} GB` : `${p.dbDiskMb} MB`} disk</li>${p.topups ? '<li>Top-ups when the tank is empty</li>' : ''}</ul>
${action}</article>`;
}

export function page(view: View): string {
  const now = Date.now();
  const { user, account: a, balance: b } = view;
  const parts: string[] = [];

  if (a && b) {
    const plan = PLANS[a.plan];
    const ended = isPaid(a.plan) && a.period_end !== null && now >= a.period_end;
    let status = '';
    if (a.plan === 'anon') status = `Anonymous demo: ${plan.allowance} Compute Fuel per day for your address, no sign-in. Refills at 00:00 UTC.`;
    else if (a.plan === 'r1') status = `${plan.allowance} Compute Fuel per day, refilled at 00:00 UTC.`;
    else if (ended) status = `Your month ended on ${day(a.period_end!)}. Renew before ${day(a.period_end! + 3 * 86_400_000)} to keep ${plan.name}; until then there is no monthly fuel, and bought fuel still works. After that, your account goes back to Runverse 1.`;
    else if (a.prepaid_plan) status = `Paid until ${day(a.period_end!)}. The next month of ${PLANS[a.prepaid_plan].name} is paid too.`;
    else if (a.next_plan === 'r1') status = `Paid until ${day(a.period_end!)}, then Runverse 1.`;
    else if (a.next_plan) status = `Paid until ${day(a.period_end!)}. Renews as ${PLANS[a.next_plan].name} (${dollars(PLANS[a.next_plan].priceMicros)}) when you approve the payment.`;
    else status = `Paid until ${day(a.period_end!)}. Renewal opens 7 days before: you approve each month's payment on KmerHosting.`;

    parts.push(`<section class="card">
<p class="muted">${user ? `Signed in as ${esc(user.email || user.id)}` : 'Not signed in'}</p>
<h2>${plan.name}</h2>
<p>${status}</p>
<div class="meters">
<div><p class="big">${number(b.total)}</p><p class="muted">Compute Fuel left</p></div>
<div><p class="big">${number(b.allowance)}<span> / ${number(view.allowance ?? 0)}</span></p><p class="muted">${plan.period === 'day' ? "Today's allowance" : "This month's allowance"}${view.refillAt && plan.period === 'day' ? `, refills ${when(view.refillAt)}` : ''}</p></div>
${a.plan !== 'anon' ? `<div><p class="big">${number(b.bought)}</p><p class="muted">Bought fuel (never expires)</p></div>` : ''}
</div>
${b.total <= 0 ? `<p class="alert">The tank is empty: projects are stopped and runs are paused. Files are kept.</p>` : ''}
<div class="actions">
${view.renewable ? button('/api/account/renew', `Renew ${PLANS[(a.next_plan && isPaid(a.next_plan) ? a.next_plan : a.plan) as PlanId].name}: ${dollars(PLANS[(a.next_plan && isPaid(a.next_plan) ? a.next_plan : a.plan) as PlanId].priceMicros)} for a month`) : ''}
${user && plan.topups && view.topup ? button('/api/fuel/topups', `Buy ${view.topup.fuel.toLocaleString('en-US')} fuel for ${dollars(view.topup.priceMicros)}`) : ''}
${user ? '' : '<a class="button" href="/api/fuel/login">Sign in with KmerHosting</a>'}
</div>
${user ? '<p class="muted small">Payments are approved by you on KmerHosting, one at a time. Nothing is ever charged automatically.</p>' : `<p class="muted small">Signing in gives you Runverse 1 for free: ${PLANS.r1.allowance} Compute Fuel per day, your projects in every browser, and paid plans when you need more.</p>`}
</section>`);

    if (view.confirm && user && view.confirm !== a.plan) {
      const p = PLANS[view.confirm];
      parts.push(`<section class="card confirm"><h2>Choose ${p.name}?</h2>
<p>${p.priceMicros ? `${dollars(p.priceMicros)} for one month, approved by you on KmerHosting. The month starts when the payment is approved, with ${p.allowance.toLocaleString('en-US')} Compute Fuel.` : 'Your paid plan ends at the end of its month.'}</p>
${button('/api/account/plan', p.priceMicros ? `Continue to KmerHosting to pay ${dollars(p.priceMicros)}` : 'Go back to Runverse 1', { plan: view.confirm })}</section>`);
    }

    if (user) {
      parts.push(`<h2 class="section">Plans</h2><div class="plans">${(['r1', 'r2', 'r3'] as PlanId[]).map(id => planCard(id, a, now)).join('')}</div>
<details class="rules"><summary>How changing plans works</summary><ul>
<li><b>Upgrade</b> (Runverse 1 to 2 or 3, or 2 to 3): you pay the full monthly price now. A new month starts when the payment is approved, with the full monthly fuel at once. What is left of the old plan's allowance is replaced; bought fuel stays.</li>
<li><b>Downgrade</b> (3 to 2, or back to Runverse 1): your plan stays until the end of the month you paid for. There is no refund for the rest of the month. You can undo it until then.</li>
<li><b>Renewal</b>: there is no automatic charge. From 7 days before the end of the month, a Renew button asks KmerHosting for the next month's payment, which you approve there. If it is not paid within 3 days after the month ends, the account goes back to Runverse 1. Projects and files are kept; above the new limits, projects cannot start until you delete some or upgrade again.</li>
<li><b>Top-ups</b> (Runverse 2 and 3): ${view.topup ? `${dollars(view.topup.priceMicros)} for ${view.topup.fuel.toLocaleString('en-US')} Compute Fuel` : 'fuel packs'}, used after the monthly allowance. Bought fuel never expires and stays with you on any plan.</li>
</ul></details>`);

      const projects = view.projects ?? [];
      parts.push(`<h2 class="section">Projects</h2>${projects.length ? `<table><tr><th>Project</th><th>Template</th><th>Size</th><th>Link works until</th></tr>${projects.map(p => `<tr>
<td><a href="/s/${p.id}">${p.id}</a></td><td>${esc(p.template)}</td>
<td><form method="post" action="/api/account/projects/${p.id}/size" class="inline"><select name="size" aria-label="Size of ${p.id}">${(view.sizes ?? []).map(s => `<option value="${s.id}"${s.id === p.size ? ' selected' : ''}>${s.label}</option>`).join('')}</select><button class="link">Save</button></form></td>
<td>${day(p.expiresAt)}</td></tr>`).join('')}</table>
<p class="muted small">A bigger size burns more fuel while the project is awake (20 per GB per hour). A new size applies the next time the project starts.</p>`
        : '<p class="muted">Projects you make in the editor while signed in show up here, in any browser.</p>'}`);

      const usage = view.usage ?? [];
      const total = (k: keyof UsageRow) => usage.reduce((n, r) => n + Number(r[k]), 0);
      parts.push(`<h2 class="section">Usage, last 7 days</h2>${usage.length ? `<table><tr><th>Day (UTC)</th><th>What</th><th>vCPU-min</th><th>GB-hours</th><th>MB sent</th><th>Fuel</th></tr>${usage.map(r => `<tr>
<td>${r.day}</td><td>${r.ws === 'runs' ? 'Snippet runs' : `Project ${esc(r.ws)}`}</td><td>${(r.cpu_ms / 60_000).toFixed(1)}</td><td>${(r.mem_mb_ms / 1024 / 3_600_000).toFixed(2)}</td><td>${(r.egress_bytes / 1e6).toFixed(1)}</td><td>${number(r.fuel_milli)}</td></tr>`).join('')}
<tr class="sum"><td colspan="5">Total</td><td>${number(total('fuel_milli'))}</td></tr></table>` : '<p class="muted">Nothing used yet.</p>'}
<p class="muted small">Compute Fuel = vCPU-minutes used + 20 &times; GB-hours of memory reserved + 50 &times; GB sent to the internet. Measured every minute.</p>`);

      const orders = view.orders ?? [];
      if (orders.length) {
        parts.push(`<h2 class="section">Payments</h2><table><tr><th>Date (UTC)</th><th>What</th><th>Price</th><th>Status</th></tr>${orders.map(o => `<tr>
<td>${when(o.created_at)}</td><td>${o.kind === 'plan' && o.plan ? `${PLANS[o.plan].name}, one month` : `${number(o.fuel_milli)} Compute Fuel`}</td><td>${dollars(o.price_micros)}</td>
<td>${o.status === 'pending' && o.approval_url ? `<a href="${esc(o.approval_url)}">${LABEL.pending}</a>` : LABEL[o.status]}</td></tr>`).join('')}</table>`);
      }
      parts.push(button('/api/account/logout', 'Sign out', {}, 'link signout'));
    } else {
      parts.push(`<h2 class="section">Plans</h2><div class="plans">${(['r1', 'r2', 'r3'] as PlanId[]).map(id => {
        const p = PLANS[id];
        return `<article class="plan"><h3>${p.name}</h3><p class="price">${p.priceMicros ? `${dollars(p.priceMicros)} <small>per month</small>` : '$0'}</p>
<p class="allow">${p.period === 'day' ? `${p.allowance} per day` : `${p.allowance.toLocaleString('en-US')} per month`}</p>
<a class="button${id === 'r1' ? '' : ' ghost'}" href="/api/fuel/login?next=${encodeURIComponent(id === 'r1' ? '/api/account' : `/api/account?plan=${id}`)}">${id === 'r1' ? 'Start free' : `Choose ${p.name}`}</a></article>`;
      }).join('')}</div>`);
    }
  } else {
    parts.push('<section class="card"><p><a class="button" href="/api/fuel/login">Sign in with KmerHosting</a></p></section>');
  }

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your account - Runverse</title>
<style>
:root{color-scheme:light dark;--ink:#0B1220;--muted:#5B6678;--line:#E3E8EF;--bg:#F7F9FC;--surface:#fff;--blue:#2563eb;--tint:#EEF3FD;--warn:#B42318}
@media (prefers-color-scheme:dark){:root{--ink:#E6ECF5;--muted:#8A96AC;--line:#1E2836;--bg:#060A12;--surface:#0C1320;--tint:#132036;--warn:#F97066}}
*{box-sizing:border-box}
body{font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:var(--bg);color:var(--ink)}
main{max-width:60rem;margin:0 auto;padding:2rem 1.25rem 4rem}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:1.5rem}
header a{color:inherit;text-decoration:none;font-weight:700;letter-spacing:-.02em;font-size:1.2rem}
header nav a{font-weight:500;font-size:.95rem;margin-left:1rem;color:var(--muted)}
h1{font-size:1.9rem;letter-spacing:-.03em;margin:.2rem 0 1rem}h2{margin:.2rem 0 .6rem;font-size:1.35rem;letter-spacing:-.02em}h2.section{margin-top:2.2rem}
h3{margin:0 0 .3rem}
.card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:1.4rem 1.5rem;margin-bottom:1rem}
.confirm{border-color:var(--blue)}
.muted{color:var(--muted)}.small{font-size:.88rem}
.meters{display:flex;flex-wrap:wrap;gap:2.2rem;margin:1rem 0}
.big{font-size:2.1rem;font-weight:650;margin:0;letter-spacing:-.03em}.big span{font-size:1rem;font-weight:400;color:var(--muted)}
.meters .muted{margin:0;font-size:.88rem}
.actions{display:flex;flex-wrap:wrap;gap:.6rem;margin:.6rem 0}
form{margin:0}form.inline{display:flex;gap:.5rem;align-items:center}
.button{display:inline-block;font:inherit;font-weight:600;padding:.6rem 1.1rem;border:1px solid var(--blue);border-radius:10px;background:var(--blue);color:#fff;text-decoration:none;cursor:pointer;transition:background-color .15s}
.button:hover{background:#1d4ed8}
.button.ghost{background:transparent;color:var(--blue)}.button.ghost:hover{background:var(--tint)}
.link{font:inherit;border:0;background:none;color:var(--blue);cursor:pointer;padding:.2rem .4rem;border-radius:6px}.link:hover{background:var(--tint)}
.signout{margin-top:2rem;color:var(--muted)}
.alert{color:var(--warn);font-weight:600}
.notice{background:var(--tint);border-radius:12px;padding:.8rem 1rem;font-weight:500}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:1rem}
.plan{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:1.2rem 1.3rem;display:flex;flex-direction:column;gap:.3rem}
.plan.current{border-color:var(--blue)}
.plan .price{font-size:1.6rem;font-weight:650;margin:0}.plan .price small{font-size:.85rem;font-weight:400;color:var(--muted)}
.plan .allow{margin:0;font-weight:600}.plan ul{padding-left:1.1rem;margin:.4rem 0 .9rem;color:var(--muted);font-size:.92rem;flex:1}
.tag{margin:0;color:var(--blue);font-weight:600}
.rules{margin-top:1rem}.rules summary{cursor:pointer;color:var(--blue);padding:.3rem .4rem;border-radius:6px;display:inline-block}.rules summary:hover{background:var(--tint)}
.rules li{margin:.4rem 0}
table{width:100%;border-collapse:collapse;font-size:.92rem;background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:.5rem .7rem;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:500}
tr.sum td{font-weight:600}
select{font:inherit;padding:.3rem .4rem;border-radius:8px;border:1px solid var(--line);background:var(--surface);color:inherit}
td a{color:var(--blue)}
</style></head><body><main>
<header><a href="/">runverse</a><nav><a href="/#pricing">Pricing</a><a href="/editor">Editor</a></nav></header>
<h1>Your account</h1>
${view.message ? `<p class="notice" role="alert">${esc(view.message)}</p>` : ''}
${parts.join('\n')}
</main></body></html>`;
}


