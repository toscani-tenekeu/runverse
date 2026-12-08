import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// The fuel ledger and the top-up orders. A balance is the sum of its ledger lines, never a stored number.
// Amounts are whole thousandths of a fuel unit ("milli"), so small runs can be counted without rounding.

export const MILLI = 1000;

/** creating: KmerHosting has not answered yet. review: paid, but not what we asked for; not credited. */
export type OrderStatus = 'creating' | 'pending' | 'paid' | 'cancelled' | 'expired' | 'failed' | 'review';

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
}

export type Ledger = ReturnType<typeof openLedger>;

export function openLedger(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS fuel_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    delta_milli INTEGER NOT NULL CHECK (delta_milli != 0),
    kind TEXT NOT NULL CHECK (kind IN ('topup', 'burn')),
    ref TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, ref)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS fuel_ledger_account ON fuel_ledger (account)');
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
  // One unfinished order per account: a double click or two tabs cannot ask for two payments.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS fuel_orders_open ON fuel_orders (account) WHERE status IN ('creating', 'pending')`);
  db.exec('CREATE TABLE IF NOT EXISTS fuel_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  const sum = db.prepare('SELECT COALESCE(SUM(delta_milli), 0) AS n FROM fuel_ledger WHERE account = ?');
  const line = db.prepare('SELECT account, delta_milli FROM fuel_ledger WHERE kind = ? AND ref = ?');
  const add = db.prepare('INSERT INTO fuel_ledger (account, delta_milli, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)');
  const byId = db.prepare('SELECT * FROM fuel_orders WHERE id = ?');
  const openFor = db.prepare(`SELECT * FROM fuel_orders WHERE account = ? AND status IN ('creating', 'pending')`);
  const insert = db.prepare(`INSERT INTO fuel_orders (id, account, price_micros, fuel_milli, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'creating', ?, ?) ON CONFLICT DO NOTHING`);
  const recent = db.prepare('SELECT * FROM fuel_orders WHERE account = ? ORDER BY created_at DESC LIMIT 20');
  const stale = db.prepare(`SELECT * FROM fuel_orders WHERE status IN ('creating', 'pending') ORDER BY updated_at LIMIT ?`);
  const attach = db.prepare(`UPDATE fuel_orders SET status = 'pending', charge_id = ?, approval_url = ?, updated_at = ?
    WHERE id = ? AND status = 'creating'`);
  const close = db.prepare(`UPDATE fuel_orders SET status = ?, updated_at = ? WHERE id = ? AND status IN ('creating', 'pending')`);
  const touch = db.prepare('UPDATE fuel_orders SET updated_at = ? WHERE id = ?');

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const balance = (account: string) => Number((sum.get(account) as { n: number }).n);
  const order = (id: string) => byId.get(id) as unknown as Order | undefined;

  return {
    balance,
    order,
    orders: (account: string) => recent.all(account) as unknown as Order[],
    open: (limit: number) => stale.all(limit) as unknown as Order[],

    /** The account's unfinished order, or a new one at this price. */
    openOrder(account: string, priceMicros: number, fuel: number): Order {
      const now = Date.now();
      insert.run(randomBytes(16).toString('hex'), account, priceMicros, fuel * MILLI, now, now);
      return openFor.get(account) as unknown as Order;
    },
    attachCharge(id: string, chargeId: string, approvalUrl: string) {
      attach.run(chargeId, approvalUrl, Date.now(), id);
    },
    closeOrder(id: string, status: 'cancelled' | 'expired' | 'failed' | 'review') {
      close.run(status, Date.now(), id);
    },
    touch(id: string) {
      touch.run(Date.now(), id);
    },

    /** Adds a paid order's fuel, once, however many times it is called. True if this call added it. */
    credit(id: string): boolean {
      return transaction(() => {
        const o = order(id);
        if (!o || o.status !== 'pending' || line.get('topup', id)) return false;
        close.run('paid', Date.now(), id);
        add.run(o.account, o.fuel_milli, 'topup', id, Date.now());
        return true;
      });
    },

    /**
     * Takes fuel for one piece of usage (`ref` names it). False, and nothing taken, if the balance is too small.
     * The same ref is never charged twice. Nothing calls this yet: Runverse does not meter usage.
     */
    burn(account: string, milli: number, ref: string): boolean {
      if (!Number.isSafeInteger(milli) || milli <= 0) throw new Error('burn needs a whole amount above 0');
      return transaction(() => {
        const done = line.get('burn', ref) as { account: string; delta_milli: number } | undefined;
        if (done) return done.account === account && done.delta_milli === -milli;
        if (balance(account) < milli) return false;
        add.run(account, -milli, 'burn', ref, Date.now());
        return true;
      });
    },

    /** Signs the wallet's session cookies; made once and kept with the data. */
    secret(): string {
      db.prepare('INSERT OR IGNORE INTO fuel_meta (key, value) VALUES (?, ?)').run('secret', randomBytes(32).toString('hex'));
      return (db.prepare('SELECT value FROM fuel_meta WHERE key = ?').get('secret') as { value: string }).value;
    },
  };
}
