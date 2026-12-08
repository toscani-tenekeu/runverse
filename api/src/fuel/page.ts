import { layout } from './layout.js';
import { MILLI, type Account, type Order, type UsageRow } from './ledger.js';
import { PLANS, isPaid, rank, type PlanId, type Size } from './plans.js';

// The account page: plan, Compute Fuel, usage, projects and payments. Plain HTML (the frame is in layout.ts); every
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

const button = (action: string, label: string, fields: Record<string, string> = {}, kind = 'btn') =>
  `<form method="post" action="${action}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('')}<button class="${kind}">${esc(label)}</button></form>`;

function planCard(id: PlanId, a: Account, now: number): string {
  const p = PLANS[id];
  const current = a.plan === id;
  const price = p.priceMicros ? `${dollars(p.priceMicros)} <small>per month</small>` : '$0';
  const allowance = p.period === 'day' ? `${p.allowance} Compute Fuel per day` : `${p.allowance.toLocaleString('en-US')} Compute Fuel per month`;
  let action = '';
  if (current) {
    action = a.next_plan && isPaid(id) ? button('/api/account/plan', `Keep ${p.name}`, { plan: id }, 'btn btn-ghost') : '<p class="tag">Your plan</p>';
  } else if (a.next_plan === id) {
    action = `<p class="tag">From ${day(a.period_end ?? now)}</p>`;
  } else if (id === 'r1') {
    action = a.plan === 'anon' ? '' : button('/api/account/plan', 'Go back to Runverse 1 at the end of the month', { plan: id }, 'btn btn-ghost');
  } else if (a.plan === 'r1' || rank(id) > rank(a.plan) || (a.period_end !== null && now >= a.period_end)) {
    action = button('/api/account/plan', `Choose ${p.name}`, { plan: id });
  } else {
    action = button('/api/account/plan', `Switch to ${p.name} at renewal`, { plan: id }, 'btn btn-ghost');
  }
  return `<article class="plan${current ? ' current' : ''}">
<h3>${p.name}</h3><p class="price">${price}</p><p class="allow">${allowance}</p>
<ul><li>Projects up to ${p.maxCpus} vCPU, ${p.maxMemoryMb / 1024} GB</li><li>${p.diskMb / 1024} GB disk per project</li>
<li>${p.kept} kept, ${p.running} running at once</li><li>Sleeps after ${p.idleMinutes >= 60 ? `${p.idleMinutes / 60} h` : `${p.idleMinutes} min`} idle</li>
<li>Per database ${p.dbMemoryMb >= 1024 ? `${p.dbMemoryMb / 1024} GB` : `${p.dbMemoryMb} MB`} memory, ${p.dbDiskMb >= 1024 ? `${p.dbDiskMb / 1024} GB` : `${p.dbDiskMb} MB`} disk</li>${p.topups ? '<li>Top-ups when the tank is empty</li>' : ''}</ul>
<div class="plan-end">${action}</div></article>`;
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
${user ? '' : '<a class="btn" href="/api/fuel/login">Sign in with KmerHosting</a>'}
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
      parts.push(`<h2 class="section">Projects</h2>${projects.length ? `<table class="rates"><thead><tr><th>Project</th><th>Template</th><th>Size</th><th>Link works until</th></tr></thead><tbody>${projects.map(p => `<tr>
<td data-label="Project"><a class="mono" href="/s/${p.id}">${p.id}</a></td><td data-label="Template">${esc(p.template)}</td>
<td data-label="Size"><form method="post" action="/api/account/projects/${p.id}/size" class="inline"><select name="size" aria-label="Size of ${p.id}">${(view.sizes ?? []).map(s => `<option value="${s.id}"${s.id === p.size ? ' selected' : ''}>${s.label}</option>`).join('')}</select><button class="btn btn-ghost btn-small">Save</button></form></td>
<td data-label="Link works until">${day(p.expiresAt)}</td></tr>`).join('')}</tbody></table>
<p class="muted small">A bigger size burns more fuel while the project is awake (20 per GB per hour). A new size applies the next time the project starts.</p>`
        : '<p class="muted">Projects you make in the editor while signed in show up here, in any browser.</p>'}`);

      const usage = view.usage ?? [];
      const total = (k: keyof UsageRow) => usage.reduce((n, r) => n + Number(r[k]), 0);
      parts.push(`<h2 class="section">Usage, last 7 days</h2>${usage.length ? `<table class="rates"><thead><tr><th>Day (UTC)</th><th>What</th><th>vCPU-min</th><th>GB-hours</th><th>MB sent</th><th>Fuel</th></tr></thead><tbody>${usage.map(r => `<tr>
<td data-label="Day (UTC)">${r.day}</td><td data-label="What">${r.ws === 'runs' ? 'Snippet runs' : `Project ${esc(r.ws)}`}</td><td data-label="vCPU-min">${(r.cpu_ms / 60_000).toFixed(1)}</td><td data-label="GB-hours">${(r.mem_mb_ms / 1024 / 3_600_000).toFixed(2)}</td><td data-label="MB sent">${(r.egress_bytes / 1e6).toFixed(1)}</td><td data-label="Fuel">${number(r.fuel_milli)}</td></tr>`).join('')}
<tr class="sum"><td colspan="5">Total</td><td data-label="Fuel">${number(total('fuel_milli'))}</td></tr></tbody></table>` : '<p class="muted">Nothing used yet.</p>'}
<p class="formula">Compute Fuel = vCPU-minutes used + 20 &times; GB-hours of memory reserved + 50 &times; GB sent to the internet. Measured every minute.</p>`);

      const orders = view.orders ?? [];
      if (orders.length) {
        parts.push(`<h2 class="section">Payments</h2><table class="rates"><thead><tr><th>Date (UTC)</th><th>What</th><th>Price</th><th>Status</th></tr></thead><tbody>${orders.map(o => `<tr>
<td data-label="Date (UTC)">${when(o.created_at)}</td><td data-label="What">${o.kind === 'plan' && o.plan ? `${PLANS[o.plan].name}, one month` : `${number(o.fuel_milli)} Compute Fuel`}</td><td data-label="Price">${dollars(o.price_micros)}</td>
<td data-label="Status">${o.status === 'pending' && o.approval_url ? `<a href="${esc(o.approval_url)}">${LABEL.pending}</a>` : LABEL[o.status]}</td></tr>`).join('')}</tbody></table>`);
      }
      parts.push(`<div class="signout">${button('/api/account/logout', 'Sign out', {}, 'btn btn-ghost btn-small')}</div>`);
    } else {
      parts.push(`<h2 class="section">Plans</h2><div class="plans">${(['r1', 'r2', 'r3'] as PlanId[]).map(id => {
        const p = PLANS[id];
        return `<article class="plan"><h3>${p.name}</h3><p class="price">${p.priceMicros ? `${dollars(p.priceMicros)} <small>per month</small>` : '$0'}</p>
<p class="allow">${p.period === 'day' ? `${p.allowance} per day` : `${p.allowance.toLocaleString('en-US')} per month`}</p>
<div class="plan-end"><a class="btn${id === 'r1' ? '' : ' btn-ghost'}" href="/api/fuel/login?next=${encodeURIComponent(id === 'r1' ? '/api/account' : `/api/account?plan=${id}`)}">${id === 'r1' ? 'Start free' : `Choose ${p.name}`}</a></div></article>`;
      }).join('')}</div>`);
    }
  } else {
    // No account to show: a refused or failed request, with its message above.
    parts.push('<p><a class="btn" href="/api/account">Back to your account</a></p>');
  }

  return layout('Your account - Runverse', `<h1>Your account</h1>
${view.message ? `<p class="notice" role="alert">${esc(view.message)}</p>` : ''}
${parts.join('\n')}`);
}
