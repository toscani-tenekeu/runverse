// Hosted plans: KmerHosting sign-in, metering, Compute Fuel, subscriptions and top-ups paid through KmerHosting.
// Off unless FUEL_TOPUPS=true (or HOSTED_PLANS=true) and every required setting is there: a self-hosted install
// never sees any of it. Prices live on the server (here and in plans.ts); the browser sends none.

export interface FuelConfig {
  /** Where visitors reach Runverse, e.g. https://runverse.example.com. */
  publicUrl: string;
  /** OAuth client registered with KmerHosting for this install. */
  clientId: string;
  /** Server-side key allowed to ask KmerHosting for a payment. Never sent to a browser or logged. */
  apiKey: string;
  apiUrl: string;
  oauthUrl: string;
  authorizeUrl: string;
  /** One top-up: its price in millionths of a US dollar, and the fuel it adds. */
  priceMicros: number;
  fuel: number;
  /** How often running projects are metered. */
  meterMs: number;
}

type Env = Record<string, string | undefined>;

const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);

function url(name: string, value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback(parsed.hostname))) {
    throw new Error(`${name} must be an https:// address`);
  }
  return value.replace(/\/+$/, '');
}

function positive(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a whole number above 0`);
  return n;
}

/** null when top-ups are off; throws when they are asked for but cannot work. */
export function fuelConfig(env: Env = process.env): FuelConfig | null {
  const on = (name: string) => env[name]?.trim().toLowerCase() === 'true';
  if (!on('FUEL_TOPUPS') && !on('HOSTED_PLANS')) return null;
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const optional = (name: string, fallback: string) => env[name]?.trim() || fallback;
  return {
    publicUrl: url('FUEL_PUBLIC_URL', required('FUEL_PUBLIC_URL')),
    clientId: required('FUEL_KH_CLIENT_ID'),
    apiKey: required('FUEL_KH_API_KEY'),
    apiUrl: url('FUEL_KH_API_URL', optional('FUEL_KH_API_URL', 'https://api.kmerhosting.com')),
    oauthUrl: url('FUEL_KH_OAUTH_URL', optional('FUEL_KH_OAUTH_URL', 'https://mcp.kmerhosting.com/oauth')),
    authorizeUrl: url('FUEL_KH_AUTHORIZE_URL', optional('FUEL_KH_AUTHORIZE_URL', 'https://dash.kmerhosting.com/oauth/authorize')),
    priceMicros: positive('FUEL_PACK_USD_MICROS', optional('FUEL_PACK_USD_MICROS', '3000000')),
    fuel: positive('FUEL_PACK_FUEL', optional('FUEL_PACK_FUEL', '4000')),
    meterMs: positive('FUEL_METER_SECONDS', optional('FUEL_METER_SECONDS', '60')) * 1000,
  };
}
