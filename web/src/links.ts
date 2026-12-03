import { useCallback, useEffect, useState } from 'react';
import { load, save } from './storage';

// Share links created from this browser. The token is what allows deleting a link early; for a project
// workspace it is the owner's key (also shown to the owner as the recovery key).
export interface SharedLink {
  id: string; language: string; expiresAt: number; token: string;
  workspace?: boolean;
  /** Project workspaces: when this browser last opened it, and whether the recovery key was shown. */
  openedAt?: number; keyShown?: boolean;
}

const KEY = 'rv-links';
const EVENT = 'rv-links-change';

const active = () => (load<SharedLink[]>(KEY) ?? []).filter(l => l.expiresAt > Date.now());

export function rememberLink(link: SharedLink) {
  save(KEY, [link, ...active().filter(l => l.id !== link.id)]);
  dispatchEvent(new Event(EVENT));
}

/** Changes a remembered link in place (new expiry, last opened…). */
export function updateLink(id: string, patch: Partial<SharedLink>) {
  const list = active();
  if (!list.some(l => l.id === id)) return;
  save(KEY, list.map(l => (l.id === id ? { ...l, ...patch } : l)));
  dispatchEvent(new Event(EVENT));
}

export function forgetLink(id: string) {
  save(KEY, active().filter(l => l.id !== id));
  dispatchEvent(new Event(EVENT));
}

export const linkUrl = (id: string) => `${location.origin}/s/${id}`;

export function useSharedLinks() {
  const [links, setLinks] = useState(active);
  const refresh = useCallback(() => setLinks(active()), []);
  useEffect(() => {
    addEventListener(EVENT, refresh);
    addEventListener('storage', refresh);
    return () => { removeEventListener(EVENT, refresh); removeEventListener('storage', refresh); };
  }, [refresh]);
  return links;
}
