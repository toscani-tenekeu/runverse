import { mayBuy, type FuelConfig } from './config.js';
import { MILLI, type Order } from './ledger.js';

// A small page without scripts: balance, one button, the last orders.

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const number = (milli: number) => (milli / MILLI).toLocaleString('en-US', { maximumFractionDigits: 2 });
const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

const LABEL: Record<Order['status'], string> = {
  creating: 'Being prepared', pending: 'Waiting for your approval', paid: 'Paid', cancelled: 'Cancelled',
  expired: 'Expired', failed: 'Failed, not charged', review: 'Needs a check by support',
};

export interface View {
  user?: { id: string; email: string };
  balance?: number;
  orders?: Order[];
  message?: string;
}

export function page(config: FuelConfig, view: View): string {
  const { user, orders = [] } = view;
  const signedOut = `<p>Sign in with your KmerHosting account to see your fuel.</p>
<p><a class="button" href="/api/fuel/login">Sign in with KmerHosting</a></p>`;
  const wallet = user && `<p class="muted">Signed in as ${esc(user.email || user.id)}</p>
<p class="balance">${number(view.balance ?? 0)} <span>Compute Fuel</span></p>
${mayBuy(config, user.id)
    ? `<form method="post" action="/api/fuel/topups"><button class="button">Buy ${number(config.fuel * MILLI)} fuel for ${dollars(config.priceMicros)}</button></form>
<p class="muted">You approve the payment on KmerHosting. Nothing is charged automatically.</p>`
    : '<p>Top-ups are not available for this account.</p>'}
${orders.length ? `<table><tr><th>Date (UTC)</th><th>Price</th><th>Fuel</th><th>Status</th></tr>${orders.map(o =>
    `<tr><td>${new Date(o.created_at).toISOString().slice(0, 16).replace('T', ' ')}</td><td>${dollars(o.price_micros)}</td><td>${number(o.fuel_milli)}</td><td>${
      o.status === 'pending' && o.approval_url ? `<a href="${esc(o.approval_url)}">${LABEL.pending}</a>` : LABEL[o.status]}</td></tr>`).join('')}</table>` : ''}
<form method="post" action="/api/fuel/logout"><button class="link">Sign out of the wallet</button></form>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Compute Fuel - Runverse</title>
<style>
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:0 auto;padding:3rem 1.25rem}
.muted{opacity:.7;font-size:.9rem}
.balance{font-size:2.5rem;font-weight:600;margin:.5rem 0}.balance span{font-size:1rem;font-weight:400}
.button{display:inline-block;font:inherit;padding:.6rem 1.1rem;border:0;border-radius:8px;background:#2563eb;color:#fff;text-decoration:none;cursor:pointer}
.link{font:inherit;border:0;background:none;color:inherit;text-decoration:underline;cursor:pointer;padding:0;margin-top:2rem}
table{width:100%;border-collapse:collapse;margin-top:1.5rem;font-size:.9rem}th,td{text-align:left;padding:.35rem .5rem .35rem 0;border-bottom:1px solid #8884}
</style></head><body>
<h1>Compute Fuel</h1>
${view.message ? `<p role="alert"><strong>${esc(view.message)}</strong></p>` : ''}
${wallet || signedOut}
<p><a href="/editor">Back to the editor</a></p>
</body></html>`;
}
