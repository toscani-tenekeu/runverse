// Browser side of the server's fair-sharing limits: a random browser id sent with every API request, the
// "did the visitor interact lately" signal the workspace heartbeat carries, and Cloudflare Turnstile for
// "New project" when the server has it on.

const KEY = 'rv-browser';
const INTERACTION_MS = 10 * 60_000; // matches WS_HEARTBEAT_INTERACTION_MINUTES

function makeId() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const browserId = (() => {
  let id: string | null = null;
  return () => {
    if (id) return id;
    try { id = localStorage.getItem(KEY); } catch { /* private mode */ }
    if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
      id = makeId();
      try { localStorage.setItem(KEY, id); } catch { /* kept for this page only */ }
    }
    return id;
  };
})();

// Every same-origin /api/ request carries the browser id (one place instead of every fetch call).
const nativeFetch = window.fetch.bind(window);
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const same = url.startsWith('/api/') || url.startsWith(`${location.origin}/api/`);
  if (!same) return nativeFetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has('x-rv-browser')) headers.set('x-rv-browser', browserId());
  return nativeFetch(input, { ...init, headers });
};

// ---- Interaction: typing, clicking, scrolling, touching ----
let lastInteraction = Date.now();
for (const ev of ['keydown', 'pointerdown', 'wheel', 'touchstart']) {
  addEventListener(ev, () => { lastInteraction = Date.now(); }, { capture: true, passive: true });
}
/** True when the visitor did something on the page lately: only then does the heartbeat keep a workspace awake. */
export const recentlyActive = () => Date.now() - lastInteraction < INTERACTION_MS;

// ---- Turnstile ----
let config: Promise<{ turnstileSiteKey: string | null }> | null = null;
const limitsConfig = () => (config ??= fetch('/api/limits').then(r => r.json()).catch(() => ({ turnstileSiteKey: null })));

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string;
      remove: (id: string) => void;
    };
  }
}

let script: Promise<void> | null = null;
const loadScript = () => (script ??= new Promise<void>((resolve, reject) => {
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  s.async = true;
  s.onload = () => resolve();
  s.onerror = () => { script = null; reject(new Error('The robot check could not load. Check your connection and try again.')); };
  document.head.appendChild(s);
}));

/**
 * A Turnstile token for creating a project, or null when the server doesn't ask for one. The widget shows in a
 * small box at the bottom of the screen only if Cloudflare wants an interaction; usually it passes on its own.
 */
export async function turnstileToken(): Promise<string | null> {
  const { turnstileSiteKey } = await limitsConfig();
  if (!turnstileSiteKey) return null;
  await loadScript();
  const box = document.createElement('div');
  box.className = 'bg-background fixed right-4 bottom-4 z-50 rounded-(--r-md) border p-2 shadow-lg';
  document.body.appendChild(box);
  try {
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The robot check took too long. Try again.')), 120_000);
      window.turnstile!.render(box, {
        sitekey: turnstileSiteKey, appearance: 'interaction-only', action: 'new-project',
        callback: (token: string) => { clearTimeout(timer); resolve(token); },
        'error-callback': () => { clearTimeout(timer); reject(new Error('The robot check failed. Reload the page and try again.')); },
      });
    });
  } finally {
    box.remove();
  }
}
