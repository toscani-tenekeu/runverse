// Compute Fuel top-ups, paid through KmerHosting. Off unless FUEL_TOPUPS=true and every required setting
// is there: a self-hosted install never sees them. Prices live here, on the server; the browser sends none.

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
  /** KmerHosting account ids that may buy; "*" is every account. Empty: nobody. */
  allowed: string[];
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
  if (env.FUEL_TOPUPS?.trim().toLowerCase() !== 'true') return null;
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
    allowed: optional('FUEL_ALLOWED_ACCOUNTS', '').split(/[\s,]+/).filter(Boolean).map(a => a.toLowerCase()),
  };
}

export const mayBuy = (config: FuelConfig, account: string) =>
  config.allowed.includes('*') || config.allowed.includes(account.toLowerCase());
