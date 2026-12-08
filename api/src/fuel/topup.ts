import type { FuelConfig } from './config.js';
import { KmerHostingError, type Charge, type KmerHosting } from './kmerhosting.js';
import { MILLI, type Ledger, type Order, type OrderKind, type OrderPurpose } from './ledger.js';
import { PLANS, type PlanId } from './plans.js';

// An order's life: creating -> pending -> paid (or closed). Fuel is added only after Runverse itself has
// asked KmerHosting about the payment: nothing a browser or a return address says is taken as proof.

type Log = { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };

const GIVE_UP_MS = 24 * 3_600_000;

export class Unavailable extends Error {}

/** What to buy: a fuel pack, or a month of a paid plan. Built on the server only. */
export interface OrderSpec { kind: OrderKind; priceMicros: number; fuel: number; plan?: PlanId; purpose?: OrderPurpose; forPeriod?: number | null }

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

export function topups(config: FuelConfig, ledger: Ledger, api: KmerHosting, log: Log) {
  const mine = (o: Order, c: Charge) => c.reference === o.id && c.customer_id.toLowerCase() === o.account
    && c.amount_micros === o.price_micros && c.currency === 'USD';

  /** An approval page is only followed on KmerHosting's own site. */
  const approvalPage = (value: unknown) => {
    try {
      const page = new URL(String(value));
      return page.origin === new URL(config.authorizeUrl).origin ? page.toString() : null;
    } catch {
      return null;
    }
  };

  async function create(o: Order) {
    const description = o.kind === 'plan' && o.plan
      ? `Runverse: ${PLANS[o.plan].name}, one month${o.purpose === 'renew' && o.for_period ? ` from ${day(o.for_period)}` : ''}`
      : `Runverse: ${(o.fuel_milli / MILLI).toLocaleString('en-US')} Compute Fuel`;
    const c = await api.createCharge(o, description, `${config.publicUrl}/api/fuel`);
    const page = approvalPage(c.approval_url);
    if (!mine(o, c) || !page) throw new KmerHostingError(0, 'KmerHosting sent a payment request that does not match the order');
    ledger.attachCharge(o.id, c.id, page);
  }

  /** Brings one order up to date. Safe to call at any time, as often as wanted. */
  async function refresh(id: string): Promise<void> {
    const o = ledger.order(id);
    if (!o || (o.status !== 'creating' && o.status !== 'pending')) return;
    try {
      // No answer last time: the same Idempotency-Key gets the same payment request, never a second one.
      if (o.status === 'creating') return await create(o);
      const c = await api.getCharge(o.charge_id!);
      if (c.id !== o.charge_id || !mine(o, c)) {
        if (c.status === 'paid') ledger.closeOrder(o.id, 'review');
        log.error({ order: o.id }, 'fuel: the payment does not match the order, nothing credited');
      } else if (c.status === 'paid') {
        ledger.credit(o.id);
      } else if (c.status === 'cancelled' || c.status === 'expired' || c.status === 'failed') {
        ledger.closeOrder(o.id, c.status);
      } else {
        ledger.touch(o.id);
      }
    } catch (error) {
      if (!(error instanceof KmerHostingError)) throw error;
      // A refused new request is closed. A request that exists stays open: it may have been paid.
      // After a day without an answer it is dropped too: nobody was ever shown a page to approve it.
      if (o.status === 'creating' && (error.final || Date.now() - o.created_at > GIVE_UP_MS)) ledger.closeOrder(o.id, 'failed');
      else ledger.touch(o.id);
      log.warn({ order: o.id, status: error.status }, `fuel: ${error.message}`);
    }
  }

  return {
    refresh,
    /** Starts (or resumes) the account's order and returns the KmerHosting page where it is approved. */
    async start(account: string, spec: OrderSpec): Promise<string> {
      const same = (o: Order) => o.price_micros === spec.priceMicros && o.fuel_milli === spec.fuel * MILLI
        && (o.plan ?? null) === (spec.plan ?? null) && (o.purpose ?? null) === (spec.purpose ?? null) && (o.for_period ?? null) === (spec.forPeriod ?? null);
      const make = () => ledger.openOrder(account, spec.priceMicros, spec.fuel, { kind: spec.kind, plan: spec.plan, purpose: spec.purpose, forPeriod: spec.forPeriod });
      let o = make();
      if (o.status === 'pending') {
        await refresh(o.id); // it may have been paid or have expired since it was shown
        o = ledger.order(o.id)!;
        if (o.status !== 'pending') o = make();
      }
      if (!same(o)) {
        // A different order is open (another plan, or a top-up asked in another tab). It may already exist at
        // KmerHosting, so it is never dropped here: the customer approves or cancels it there.
        throw new Unavailable('Another payment is waiting for your approval on KmerHosting. Approve or cancel it there first (it also expires after an hour). Nothing was charged.');
      }
      if (o.status === 'creating') await refresh(o.id);
      const now = ledger.order(o.id)!;
      if (now.status !== 'pending' || !now.approval_url) throw new Unavailable('Payments are not available right now. Nothing was charged.');
      return now.approval_url;
    },
    /** Payments approved while nobody was looking at the page. */
    async sweep() {
      for (const o of ledger.open(20)) await refresh(o.id);
    },
  };
}
