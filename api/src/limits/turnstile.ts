import { LIMITS } from './config.js';

// Cloudflare Turnstile on "New project" (and copies): on only when TURNSTILE_SITE_KEY and TURNSTILE_SECRET
// are set. The editor sends the widget's token in x-turnstile-token; it is checked once with Siteverify.

const VERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export async function verifyTurnstile(token: string | undefined, ip: string): Promise<string | null> {
  if (!LIMITS.turnstile.enabled) return null;
  if (!token || token.length > 2048) return 'Please complete the check that you are not a robot, then try again.';
  try {
    const body = new URLSearchParams({ secret: LIMITS.turnstile.secret, response: token, remoteip: ip });
    const r = await fetch(VERIFY, { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    const data = await r.json() as { success?: boolean; 'error-codes'?: string[] };
    if (data.success) return null;
    return 'The robot check did not pass. Reload the page and try again.';
  } catch {
    // Cloudflare not answering must not lock everyone out: the other limits still apply.
    return null;
  }
}
