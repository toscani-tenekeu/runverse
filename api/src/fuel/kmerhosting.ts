import type { FuelConfig } from './config.js';

// The two things Runverse asks KmerHosting.
//
// 1. Who is this? Available today: OAuth authorization code with PKCE (scope account:read), then
//    GET /v1/account. The token is used for that one request and revoked.
//
// 2. Take a payment: the KmerHosting charge-request API (KmerHosting/api, docs in KmerHosting/dash
//    docs/CHARGE_REQUESTS.md). The server key must be a KmerHosting merchant key (scope charges:write,
//    granted by KmerHosting) used from its registered IPv4 address, and return_url must be one of the
//    merchant's registered addresses (here <FUEL_PUBLIC_URL>/api/fuel).
//
//    POST /v1/charge-requests      Authorization: Bearer <server key>, Idempotency-Key: <one per order>
//      { customer_id, amount_micros, currency: "USD", reference, description, return_url }
//      201 created, 200 for a repeated Idempotency-Key with the same body.
//    GET  /v1/charge-requests/{id} Authorization: Bearer <server key>
//    Both answer { data: { id, status, customer_id, amount_micros, currency, reference, approval_url, ... } }
//    with status pending | paid | cancelled | expired | failed; approval_url is
//    https://dash.kmerhosting.com/pay/?request=<id>. Only that customer can approve the request, and is
//    charged at most once. A refund keeps "paid" (refunded_amount_micros); Runverse does not take fuel back.

export interface Charge {
  id: string;
  status: 'pending' | 'paid' | 'cancelled' | 'expired' | 'failed';
  customer_id: string;
  amount_micros: number;
  currency: string;
  reference: string;
  approval_url: string;
}

export class KmerHostingError extends Error {
  /** status 0: no usable answer (network, timeout, bad body). */
  constructor(public status: number, message: string) { super(message); }
  /** KmerHosting understood and refused: the same request will not work later. */
  get final() { return this.status >= 400 && this.status < 500 && this.status !== 409 && this.status !== 429; }
}

async function send(url: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    // No redirects: a key or a code must only ever reach the address in the configuration.
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new KmerHostingError(0, 'KmerHosting did not answer');
  }
  const body = await response.json().catch(() => null) as { error?: { code?: unknown } | string } | null;
  if (!response.ok) {
    const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
    throw new KmerHostingError(response.status, `KmerHosting answered ${response.status}${typeof code === 'string' ? ` (${code.slice(0, 60)})` : ''}`);
  }
  return body;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

function charge(body: unknown): Charge {
  const c = (body as { data?: Partial<Charge> } | null)?.data;
  if (!c || typeof c.id !== 'string' || !ID.test(c.id) || typeof c.status !== 'string' || typeof c.customer_id !== 'string'
    || typeof c.amount_micros !== 'number' || typeof c.currency !== 'string' || typeof c.reference !== 'string') {
    throw new KmerHostingError(0, 'KmerHosting sent an unexpected answer');
  }
  return c as Charge;
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
  body: new URLSearchParams(fields).toString(),
});

export function kmerhosting(config: FuelConfig) {
  const auth = { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' };
  return {
    /** Trades an authorization code for the account it belongs to. */
    async account(code: string, verifier: string, redirectUri: string): Promise<{ id: string; email: string }> {
      const token = (await send(`${config.oauthUrl}/token`, form({
        grant_type: 'authorization_code', client_id: config.clientId, code, code_verifier: verifier, redirect_uri: redirectUri,
      })) as { access_token?: unknown } | null)?.access_token;
      if (typeof token !== 'string') throw new KmerHostingError(0, 'KmerHosting sent no access token');
      try {
        const a = (await send(`${config.apiUrl}/v1/account`, { headers: { authorization: `Bearer ${token}` } }) as
          { data?: { id?: unknown; email?: unknown; status?: unknown } } | null)?.data;
        if (typeof a?.id !== 'string' || !ID.test(a.id) || a.status !== 'active') throw new KmerHostingError(403, 'This KmerHosting account is not active');
        return { id: a.id.toLowerCase(), email: typeof a.email === 'string' ? a.email.slice(0, 254) : '' };
      } finally {
        await send(`${config.oauthUrl}/revoke`, form({ token, client_id: config.clientId })).catch(() => undefined);
      }
    },

    async createCharge(order: { id: string; account: string; price_micros: number }, description: string, returnUrl: string): Promise<Charge> {
      return charge(await send(`${config.apiUrl}/v1/charge-requests`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': `rv-fuel-${order.id}` },
        body: JSON.stringify({
          customer_id: order.account, amount_micros: order.price_micros, currency: 'USD',
          reference: order.id, description, return_url: returnUrl,
        }),
      }));
    },

    async getCharge(id: string): Promise<Charge> {
      return charge(await send(`${config.apiUrl}/v1/charge-requests/${encodeURIComponent(id)}`, { headers: auth }));
    },
  };
}

export type KmerHosting = ReturnType<typeof kmerhosting>;
