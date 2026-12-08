import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  GRACE_MS, PLANS, RENEW_WINDOW_MS, addMonth, isPaid, isPlan, utcDay, type PlanId, type Tier,
} from './plans.js';

// Accounts, the fuel ledger, usage and orders. A balance is the sum of its ledger lines, never a stored number.
// Amounts are whole thousandths of a fuel unit ("milli"), so small runs can be counted without rounding.
//
// Two buckets: "allowance" (the plan's daily or monthly fuel; what is left expires when the period changes)
// and "bought" (top-ups; never expire). Usage takes from the allowance first, then from bought fuel, and
// never goes below zero. Every line has a unique ref, so replaying any step adds nothing.

export const MILLI = 1000;

/** creating: KmerHosting has not answered yet. review: paid, but not what we asked for; not credited. */
export type OrderStatus = 'creating' | 'pending' | 'paid' | 'cancelled' | 'expired' | 'failed' | 'review';
export type OrderKind = 'topup' | 'plan';
/** start: a new plan (or an upgrade) from the moment it is paid. renew: the next month of the current plan. */
export type OrderPurpose = 'start' | 'renew';

export interface Order {
  id: string;
  account: string;
  price_micros: number;
  fuel_milli: number;
  status: OrderStatus;
  charge_id: string | null;
  approval_url: string | null;
  created_at: number;
  updated_at: number;
  kind: OrderKind;
  plan: PlanId | null;
  purpose: OrderPurpose | null;
  /** renew: the end of the period this order renews. */
  for_period: number | null;
}

export interface Account {
  id: string;
  email: string;
  plan: Tier;
  /** Paid plans: the month that is paid for. */
  period_start: number | null;
  period_end: number | null;
  /** Paid plans: what follows this period (r1 = cancel at the end, another paid plan = switch at renewal). */
  next_plan: PlanId | null;
  /** A renewal already paid for the next period (paid before the current one ended). */
  prepaid_plan: PlanId | null;
  allowance_key: string | null;
  empty_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface Usage { cpuMs: number; memMbMs: number; egressBytes: number }
export interface UsageRow { day: string; ws: string; cpu_ms: number; mem_mb_ms: number; egress_bytes: number; fuel_milli: number }

export type Ledger = ReturnType<typeof openLedger>;

const ANON_KEEP_MS = 3 * 86_400_000;

export function openLedger(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL DEFAULT '',
    plan TEXT NOT NULL CHECK (plan IN ('anon', 'r1', 'r2', 'r3')),
    period_start INTEGER,
    period_end INTEGER,
    next_plan TEXT,
    prepaid_plan TEXT,
    allowance_key TEXT,
    empty_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    bucket TEXT NOT NULL CHECK (bucket IN ('allowance', 'bought')),
    delta_milli INTEGER NOT NULL CHECK (delta_milli != 0),
    ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (ref, bucket)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS fuel_lines_account ON fuel_lines (account, bucket)');
  db.exec('CREATE INDEX IF NOT EXISTS fuel_lines_created ON fuel_lines (created_at)');
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_usage (
    account TEXT NOT NULL,
    day TEXT NOT NULL,
    ws TEXT NOT NULL,
    cpu_ms INTEGER NOT NULL DEFAULT 0,
    mem_mb_ms INTEGER NOT NULL DEFAULT 0,
    egress_bytes INTEGER NOT NULL DEFAULT 0,
    fuel_milli INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account, day, ws)
  )`);
  // Last counters read from each container (Docker id), so a restart of the API never counts anything twice.
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_meter (
    key TEXT PRIMARY KEY,
    started TEXT NOT NULL,
    value INTEGER NOT NULL,
    at INTEGER NOT NULL
  )`);
  // Projects owned by a signed-in account, and the size picked for each.
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_projects (
    ws TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    size TEXT NOT NULL,
    disk_mb INTEGER,
    created_at INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS fuel_projects_account ON fuel_projects (account)');
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_orders (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    price_micros INTEGER NOT NULL,
    fuel_milli INTEGER NOT NULL,
    status TEXT NOT NULL,
    charge_id TEXT UNIQUE,
    approval_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  const cols = new Set((db.prepare('PRAGMA table_info(fuel_orders)').all() as { name: string }[]).map(c => c.name));
  if (!cols.has('kind')) db.exec(`ALTER TABLE fuel_orders ADD COLUMN kind TEXT NOT NULL DEFAULT 'topup'`);
  if (!cols.has('plan')) db.exec('ALTER TABLE fuel_orders ADD COLUMN plan TEXT');
  if (!cols.has('purpose')) db.exec('ALTER TABLE fuel_orders ADD COLUMN purpose TEXT');
  if (!cols.has('for_period')) db.exec('ALTER TABLE fuel_orders ADD COLUMN for_period INTEGER');
  // One unfinished order of each kind per account: a double click or two tabs cannot ask for two payments.
  db.exec('DROP INDEX IF EXISTS fuel_orders_open');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS fuel_orders_open_kind ON fuel_orders (account, kind) WHERE status IN ('creating', 'pending')`);
  db.exec('CREATE TABLE IF NOT EXISTS fuel_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  // 1.5.0 kept top-ups in fuel_ledger: carry them over once, as bought fuel (the old table is left as it was).
  const hasOld = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fuel_ledger'`).get();
  if (hasOld && !db.prepare(`SELECT 1 FROM fuel_meta WHERE key = 'lines_v2'`).get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`INSERT OR IGNORE INTO fuel_lines (account, bucket, delta_milli, ref, created_at)
        SELECT account, 'bought', delta_milli, kind || ':' || ref, created_at FROM fuel_ledger`);
      db.exec(`INSERT OR IGNORE INTO fuel_accounts (id, plan, created_at, updated_at)
        SELECT DISTINCT account, 'r1', MIN(created_at), MIN(created_at) FROM fuel_ledger GROUP BY account`);
      db.prepare(`INSERT INTO fuel_meta (key, value) VALUES ('lines_v2', ?)`).run(String(Date.now()));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  const q = {
    sum: db.prepare('SELECT bucket, COALESCE(SUM(delta_milli), 0) AS n FROM fuel_lines WHERE account = ? GROUP BY bucket'),
    sumBucket: db.prepare('SELECT COALESCE(SUM(delta_milli), 0) AS n FROM fuel_lines WHERE account = ? AND bucket = ?'),
    hasRef: db.prepare('SELECT 1 FROM fuel_lines WHERE ref = ? LIMIT 1'),
    add: db.prepare('INSERT OR IGNORE INTO fuel_lines (account, bucket, delta_milli, ref, created_at) VALUES (?, ?, ?, ?, ?)'),
    account: db.prepare('SELECT * FROM fuel_accounts WHERE id = ?'),
    insertAccount: db.prepare(`INSERT OR IGNORE INTO fuel_accounts (id, email, plan, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`),
    setEmail: db.prepare('UPDATE fuel_accounts SET email = ?, updated_at = ? WHERE id = ? AND email != ?'),
    setPlan: db.prepare(`UPDATE fuel_accounts SET plan = ?, period_start = ?, period_end = ?, next_plan = ?, prepaid_plan = ?, updated_at = ? WHERE id = ?`),
    setNext: db.prepare('UPDATE fuel_accounts SET next_plan = ?, updated_at = ? WHERE id = ?'),
    setPrepaid: db.prepare('UPDATE fuel_accounts SET prepaid_plan = ?, updated_at = ? WHERE id = ?'),
    setKey: db.prepare('UPDATE fuel_accounts SET allowance_key = ?, updated_at = ? WHERE id = ?'),
    setEmpty: db.prepare('UPDATE fuel_accounts SET empty_at = ? WHERE id = ?'),
    paidAccounts: db.prepare(`SELECT id FROM fuel_accounts WHERE plan IN ('r2', 'r3')`),
    usageAdd: db.prepare(`INSERT INTO fuel_usage (account, day, ws, cpu_ms, mem_mb_ms, egress_bytes, fuel_milli) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account, day, ws) DO UPDATE SET cpu_ms = cpu_ms + excluded.cpu_ms, mem_mb_ms = mem_mb_ms + excluded.mem_mb_ms,
      egress_bytes = egress_bytes + excluded.egress_bytes, fuel_milli = fuel_milli + excluded.fuel_milli`),
    usageSince: db.prepare('SELECT day, ws, cpu_ms, mem_mb_ms, egress_bytes, fuel_milli FROM fuel_usage WHERE account = ? AND day >= ? ORDER BY day DESC, ws'),
    meterGet: db.prepare('SELECT started, value, at FROM fuel_meter WHERE key = ?'),
    meterSet: db.prepare('INSERT INTO fuel_meter (key, started, value, at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET started = excluded.started, value = excluded.value, at = excluded.at'),
    meterPurge: db.prepare('DELETE FROM fuel_meter WHERE at < ?'),
    project: db.prepare('SELECT * FROM fuel_projects WHERE ws = ?'),
    addProject: db.prepare('INSERT OR IGNORE INTO fuel_projects (ws, account, size, created_at) VALUES (?, ?, ?, ?)'),
    setSize: db.prepare('UPDATE fuel_projects SET size = ? WHERE ws = ? AND account = ?'),
    setDisk: db.prepare('UPDATE fuel_projects SET disk_mb = ? WHERE ws = ?'),
    purgeAnonLines: db.prepare(`DELETE FROM fuel_lines WHERE account LIKE 'ip:%' AND created_at < ?`),
    purgeAnonUsage: db.prepare(`DELETE FROM fuel_usage WHERE account LIKE 'ip:%' AND day < ?`),
    purgeAnonAccounts: db.prepare(`DELETE FROM fuel_accounts WHERE plan = 'anon' AND updated_at < ?`),
    order: db.prepare('SELECT * FROM fuel_orders WHERE id = ?'),
    openFor: db.prepare(`SELECT * FROM fuel_orders WHERE account = ? AND kind = ? AND status IN ('creating', 'pending')`),
    insertOrder: db.prepare(`INSERT INTO fuel_orders (id, account, price_micros, fuel_milli, status, created_at, updated_at, kind, plan, purpose, for_period)
      VALUES (?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`),
    recent: db.prepare('SELECT * FROM fuel_orders WHERE account = ? ORDER BY created_at DESC LIMIT 20'),
    stale: db.prepare(`SELECT * FROM fuel_orders WHERE status IN ('creating', 'pending') ORDER BY updated_at LIMIT ?`),
    attach: db.prepare(`UPDATE fuel_orders SET status = 'pending', charge_id = ?, approval_url = ?, updated_at = ? WHERE id = ? AND status = 'creating'`),
    close: db.prepare(`UPDATE fuel_orders SET status = ?, updated_at = ? WHERE id = ? AND status IN ('creating', 'pending')`),
    touch: db.prepare('UPDATE fuel_orders SET updated_at = ? WHERE id = ?'),
  };

  // These read the workspaces table, which the workspaces module makes: prepared when first used.
  const lazy = (sql: string) => { let st: ReturnType<DatabaseSync['prepare']> | null = null; return () => (st ??= db.prepare(sql)); };
  const projectsQ = lazy(`SELECT p.ws, p.size, p.created_at, w.template FROM fuel_projects p JOIN workspaces w ON w.id = p.ws WHERE p.account = ? ORDER BY p.created_at DESC`);
  const projectCountQ = lazy('SELECT COUNT(*) AS n FROM fuel_projects p JOIN workspaces w ON w.id = p.ws WHERE p.account = ?');
  const forgetProjectsQ = lazy('DELETE FROM fuel_projects WHERE ws NOT IN (SELECT id FROM workspaces)');

  let depth = 0;
  function tx<T>(work: () => T): T {
    if (depth > 0) return work();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const result = work();
      depth--;
      db.exec('COMMIT');
      return result;
    } catch (error) {
      depth--;
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const row = (id: string) => q.account.get(id) as unknown as Account | undefined;
  const bucket = (id: string, b: 'allowance' | 'bought') => Number((q.sumBucket.get(id, b) as { n: number }).n);
  const line = (account: string, b: 'allowance' | 'bought', milli: number, ref: string, at: number) => {
    if (milli !== 0) q.add.run(account, b, milli, ref, at);
  };
  const order = (id: string) => q.order.get(id) as unknown as Order | undefined;

  /** Applies what time has decided for a paid plan: a prepaid renewal, a downgrade, the end of the grace period. */
  function advance(a: Account, now: number): Account {
    let changed = false;
    for (let i = 0; i < 24 && isPaid(a.plan) && a.period_end !== null && now >= a.period_end; i++) {
      if (a.prepaid_plan) {
        q.setPlan.run(a.prepaid_plan, a.period_end, addMonth(a.period_end), null, null, now, a.id);
      } else if (a.next_plan === 'r1' || now >= a.period_end + GRACE_MS) {
        q.setPlan.run('r1', null, null, null, null, now, a.id);
      } else break; // in the grace period: the plan stays until it is renewed or the grace ends
      a = row(a.id)!;
      changed = true;
    }
    return changed ? row(a.id)! : a;
  }

  /** The allowance period an account is in now, and how much fuel it brings. */
  function period(a: Account, now: number): { key: string; amount: number; endsAt: number | null } {
    const p = PLANS[a.plan];
    if (p.period === 'day') {
      const day = utcDay(now);
      return { key: `d:${day}`, amount: p.allowance, endsAt: Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10) + 1) };
    }
    if (a.period_end !== null && now < a.period_end) return { key: `p:${a.period_start}`, amount: p.allowance, endsAt: a.period_end };
    return { key: `g:${a.period_end}`, amount: 0, endsAt: null }; // grace: no monthly fuel until renewed
  }

  /** Brings an account up to date (plan changes, the period's allowance). Safe to call any time. */
  function sync(id: string, now = Date.now()): Account | undefined {
    return tx(() => {
      let a = row(id);
      if (!a) return undefined;
      a = advance(a, now);
      const p = period(a, now);
      if (a.allowance_key !== p.key) {
        const left = bucket(id, 'allowance');
        // The old period's allowance expires; the new one starts full.
        if (left > 0) line(id, 'allowance', -left, `expire:${id}:${a.allowance_key ?? 'none'}:${p.key}`, now);
        if (left < 0) line(id, 'allowance', -left, `fix:${id}:${a.allowance_key ?? 'none'}:${p.key}`, now);
        if (p.amount > 0) line(id, 'allowance', p.amount * MILLI, `grant:${id}:${p.key}`, now);
        q.setKey.run(p.key, now, id);
        a = row(id)!;
      }
      return a;
    });
  }

  function balances(id: string, now = Date.now()) {
    sync(id, now);
    let allowance = 0, bought = 0;
    for (const r of q.sum.all(id) as { bucket: string; n: number }[]) {
      if (r.bucket === 'allowance') allowance = Number(r.n); else bought = Number(r.n);
    }
    return { allowance: Math.max(0, allowance), bought: Math.max(0, bought), total: Math.max(0, allowance) + Math.max(0, bought) };
  }

  /** Applies a paid plan order to its account (inside the crediting transaction). */
  function applyPlan(o: Order, now: number) {
    let a = advance(row(o.account)!, now);
    const plan = o.plan!;
    const renewing = o.purpose === 'renew' && isPaid(a.plan) && a.period_end === o.for_period;
    if (renewing && now < a.period_end!) {
      // Paid before the period ended: the next month starts when this one ends.
      q.setPrepaid.run(plan, now, a.id);
    } else if (renewing) {
      // Paid during the grace period: the new month follows the old one without a gap.
      let start = a.period_end!, end = addMonth(start);
      while (end <= now) { start = end; end = addMonth(start); }
      q.setPlan.run(plan, start, end, null, null, now, a.id);
    } else {
      // A new plan or an upgrade (or a late renewal after the plan already ended): a month from now.
      q.setPlan.run(plan, now, addMonth(now), null, null, now, a.id);
    }
    a = row(a.id)!;
    q.setEmpty.run(null, a.id);
    sync(a.id, now);
  }

  return {
    MILLI,
    tx,
    sync,
    balances,
    balance: (id: string) => balances(id).total,
    period: (id: string, now = Date.now()) => { const a = sync(id, now); return a ? period(a, now) : null; },

    // ---- Accounts ----
    account: (id: string, now = Date.now()) => sync(id, now),
    /** A KmerHosting account (Runverse 1 the first time) or an anonymous address ("ip:<hash>"). */
    ensureAccount(id: string, email = '', now = Date.now()): Account {
      const tier: Tier = id.startsWith('ip:') ? 'anon' : 'r1';
      tx(() => {
        q.insertAccount.run(id, email, tier, now, now);
        if (email) q.setEmail.run(email, now, id, email);
        if (tier === 'anon') q.setKey.run(row(id)!.allowance_key, now, id); // keeps it from being purged while in use
      });
      return sync(id, now)!;
    },
    paidAccounts: () => (q.paidAccounts.all() as { id: string }[]).map(r => r.id),
    setNextPlan(id: string, next: PlanId | null, now = Date.now()) {
      const a = sync(id, now);
      if (!a || !isPaid(a.plan)) return false;
      q.setNext.run(next === a.plan ? null : next, now, id);
      return true;
    },
    markEmpty: (id: string, at: number | null) => { q.setEmpty.run(at, id); },
    /** Can the renewal of the current paid period be paid now? */
    renewable(a: Account, now = Date.now()) {
      return isPaid(a.plan) && a.period_end !== null && !a.prepaid_plan && a.next_plan !== 'r1'
        && now >= a.period_end - RENEW_WINDOW_MS && now < a.period_end + GRACE_MS;
    },

    // ---- Fuel ----
    /**
     * Takes fuel for one piece of usage (`ref` names it): from the allowance first, then bought fuel, never
     * below zero. Returns what was taken and what could not be (short). The same ref is never taken twice.
     */
    burn(id: string, milli: number, ref: string, now = Date.now()): { taken: number; short: number; left: number } {
      if (!Number.isSafeInteger(milli) || milli < 0) throw new Error('burn needs a whole amount of 0 or more');
      return tx(() => {
        sync(id, now);
        const a = Math.max(0, bucket(id, 'allowance')), b = Math.max(0, bucket(id, 'bought'));
        if (q.hasRef.get(`burn:${ref}`)) return { taken: 0, short: 0, left: a + b };
        const fromA = Math.min(a, milli), fromB = Math.min(b, milli - fromA);
        line(id, 'allowance', -fromA, `burn:${ref}`, now);
        line(id, 'bought', -fromB, `burn:${ref}`, now);
        return { taken: fromA + fromB, short: milli - fromA - fromB, left: a + b - fromA - fromB };
      });
    },
    /** Records usage for the account page (fuel already taken with burn). */
    addUsage(id: string, ws: string, u: Usage, fuel: number, now = Date.now()) {
      q.usageAdd.run(id, utcDay(now), ws, Math.round(u.cpuMs), Math.round(u.memMbMs), Math.round(u.egressBytes), fuel);
    },
    usage: (id: string, sinceDay: string) => q.usageSince.all(id, sinceDay) as unknown as UsageRow[],
    meter: {
      get: (key: string) => q.meterGet.get(key) as { started: string; value: number; at: number } | undefined,
      set: (key: string, started: string, value: number, at: number) => { q.meterSet.run(key, started, value, at); },
      purge: (before: number) => Number(q.meterPurge.run(before).changes),
    },

    // ---- Projects of signed-in accounts ----
    project: (ws: string) => q.project.get(ws) as { ws: string; account: string; size: string; disk_mb: number | null } | undefined,
    projects: (account: string) => projectsQ().all(account) as { ws: string; size: string; created_at: number; template: string }[],
    projectCount: (account: string) => Number((projectCountQ().get(account) as { n: number }).n),
    addProject: (ws: string, account: string, size: string) => { q.addProject.run(ws, account, size, Date.now()); },
    setSize: (ws: string, account: string, size: string) => Number(q.setSize.run(size, ws, account).changes) > 0,
    setDisk: (ws: string, mb: number) => { q.setDisk.run(mb, ws); },
    forgetProjects: () => Number(forgetProjectsQ().run().changes),

    /** The anonymous demo keeps only a few days of data. */
    purgeAnon(now = Date.now()) {
      const before = now - ANON_KEEP_MS;
      return tx(() => Number(q.purgeAnonLines.run(before).changes) + Number(q.purgeAnonUsage.run(utcDay(before)).changes)
        + Number(q.purgeAnonAccounts.run(before).changes));
    },

    // ---- Orders ----
    order,
    orders: (account: string) => q.recent.all(account) as unknown as Order[],
    open: (limit: number) => q.stale.all(limit) as unknown as Order[],
    openOf: (account: string, kind: OrderKind) => q.openFor.get(account, kind) as unknown as Order | undefined,

    /** The account's unfinished order of this kind, or a new one. */
    openOrder(account: string, priceMicros: number, fuel: number, extra: { kind?: OrderKind; plan?: PlanId; purpose?: OrderPurpose; forPeriod?: number | null } = {}): Order {
      const now = Date.now();
      const kind = extra.kind ?? 'topup';
      q.insertOrder.run(randomBytes(16).toString('hex'), account, priceMicros, fuel * MILLI, now, now, kind,
        extra.plan ?? null, extra.purpose ?? null, extra.forPeriod ?? null);
      return q.openFor.get(account, kind) as unknown as Order;
    },
    attachCharge(id: string, chargeId: string, approvalUrl: string) {
      q.attach.run(chargeId, approvalUrl, Date.now(), id);
    },
    closeOrder(id: string, status: 'cancelled' | 'expired' | 'failed' | 'review') {
      q.close.run(status, Date.now(), id);
    },
    touch(id: string) {
      q.touch.run(Date.now(), id);
    },

    /** Delivers a paid order (fuel or a plan), once, however many times it is called. True if this call did it. */
    credit(id: string, now = Date.now()): boolean {
      return tx(() => {
        const o = order(id);
        if (!o || o.status !== 'pending') return false;
        if (Number(q.close.run('paid', now, id).changes) !== 1) return false;
        if (o.kind === 'plan') {
          if (!isPlan(o.plan) || !isPaid(o.plan)) throw new Error(`order ${id} has no paid plan`);
          applyPlan(o, now);
        } else {
          if (q.hasRef.get(`topup:${id}`)) return false;
          line(o.account, 'bought', o.fuel_milli, `topup:${id}`, now);
          q.setEmpty.run(null, o.account);
        }
        return true;
      });
    },

    /** Signs the session cookies and hashes addresses; made once and kept with the data. */
    secret(): string {
      db.prepare('INSERT OR IGNORE INTO fuel_meta (key, value) VALUES (?, ?)').run('secret', randomBytes(32).toString('hex'));
      return (db.prepare('SELECT value FROM fuel_meta WHERE key = ?').get('secret') as { value: string }).value;
    },
  };
}
