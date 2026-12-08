import { createHmac, timingSafeEqual } from 'node:crypto';

// Signed, short-lived cookies for the fuel wallet. They are separate from Runverse's own sign-in and open
// nothing but the wallet.

export function cookies(secret: string, secure: boolean) {
  // __Host- stops a sibling subdomain (such as a project preview) from planting the cookie.
  const prefix = secure ? '__Host-' : '';
  const sign = (name: string, payload: string) => createHmac('sha256', secret).update(`${name}.${payload}`).digest('base64url');
  const header = (name: string, value: string, maxAge: number) =>
    `${prefix}${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

  return {
    set(name: string, data: object, maxAge: number): string {
      const payload = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + maxAge * 1000 })).toString('base64url');
      return header(name, `${payload}.${sign(name, payload)}`, maxAge);
    },
    clear: (name: string) => header(name, '', 0),
    get<T>(name: string, cookieHeader: string | undefined): T | null {
      const full = `${prefix}${name}=`;
      const raw = cookieHeader?.split(';').map(p => p.trim()).find(p => p.startsWith(full))?.slice(full.length);
      const [payload, signature] = raw?.split('.') ?? [];
      if (!payload || !signature) return null;
      const want = Buffer.from(sign(name, payload));
      const got = Buffer.from(signature);
      if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString()) as T & { exp: number };
      return data.exp > Date.now() ? data : null;
    },
  };
}
