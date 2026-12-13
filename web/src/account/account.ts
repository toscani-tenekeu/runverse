import { query } from '@solidjs/router';
import { rememberLink, type SharedLink } from '../links';
import { load } from '../storage';

// Hosted plans: who is signed in (KmerHosting), the plan and the Compute Fuel left. A self-hosted install
// has no /api/account/me (404): then nothing here shows.
export interface AccountInfo {
  enabled: boolean;
  signedIn: boolean;
  email: string | null;
  plan: { id: 'anon' | 'r1' | 'r2' | 'r3'; name: string };
  fuel: { total: number; allowance: number; bought: number; period: number };
  refillAt: number | null;
  periodEnd: number | null;
  renewDue: boolean;
  accountUrl: string;
}

export const ACCOUNT_URL = '/api/account';

export async function getAccount(): Promise<AccountInfo | null> {
  const res = await fetch('/api/account/me');
  if (!res.ok) return null;
  return res.json() as Promise<AccountInfo>;
}

/** Cached for @solidjs/router; AccountBadge revalidates it every minute. */
export const accountQuery = query(getAccount, 'account');

let synced: Promise<void> | null = null;
/**
 * A signed-in account's projects, with their owner keys, added to this browser's list: a project made in
 * another browser opens here too. Once per page load; nothing happens when nobody is signed in.
 */
export function syncAccountProjects(): Promise<void> {
  return (synced ??= (async () => {
    try {
      const res = await fetch('/api/account/projects');
      if (!res.ok) return;
      const { projects } = await res.json() as { projects: { id: string; template: string; expiresAt: number; token: string }[] };
      const known = new Set((load<SharedLink[]>('rv-links') ?? []).map(l => l.id));
      for (const p of projects) {
        if (!known.has(p.id)) rememberLink({ id: p.id, language: p.template, expiresAt: p.expiresAt, token: p.token, workspace: true, keyShown: true });
      }
    } catch { /* offline or self-hosted */ }
  })());
}
