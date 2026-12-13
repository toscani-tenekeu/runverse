// Preview of a backend framework project (Laravel, Django, Flask, FastAPI, Express).
// The app never listens on a port: each request (the address bar, a link, a form, a fetch() from the page) runs
// it once in the sandbox, and the page it returns is shown here.
import { createSignal, Match, onCleanup, onMount, Show, Switch } from 'solid-js';
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon, RotateCwIcon } from 'lucide-solid';
import { runCode, type Code, type CodeFile, type HttpResponse } from './api';
import { injectBridge, inlineAssets, type LogLine } from './preview';
import { exposeHandle, type HandleRef } from '@/lib/utils';
import './workspace.css';

export interface ServerPreviewHandle {
  /** Sends the address bar's request again (the Run button). */
  reload: () => void;
}

/** Turns any URL the app wrote into a path on the app: "/a?b", "http://localhost/a" or relative to the page. */
export function appPath(href: string, current: string) {
  try {
    const url = new URL(href, `http://localhost${current}`);
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1' && url.hostname !== 'testserver') return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

export interface ServerPreviewProps {
  code: Code;
  onLog: (line: LogLine) => void;
  ref?: HandleRef<ServerPreviewHandle>;
}

interface Shown {
  path: string;
  status: number;
  type: string;
  body: string; // text
  doc: string | null; // HTML pages, ready for the frame
  ms: number;
}

const decode = (base64: string) => {
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};
const encode = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const header = (res: HttpResponse, name: string) => res.headers.find(h => h[0].toLowerCase() === name)?.[1] ?? '';

// Inside the frame: links, forms and fetch() to the app go to the editor, which runs the request.
const NAV_BRIDGE = (current: string) => `<script>(() => {
  const here = ${JSON.stringify(current)};
  const base = 'http://localhost' + here;
  const local = href => {
    try {
      const url = new URL(href, base);
      if (!['localhost', '127.0.0.1', 'testserver'].includes(url.hostname)) return null;
      return url.pathname + url.search + url.hash;
    } catch { return null; }
  };
  const go = (method, path, type, body) => parent.postMessage({ __rv_nav: { method, path, type, body } }, '*');
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a || e.defaultPrevented || a.target === '_blank') return;
    const href = a.getAttribute('href');
    if (href.startsWith('#')) return;
    const path = local(href);
    if (path === null) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); return; }
    e.preventDefault();
    go('GET', path);
  });
  document.addEventListener('submit', e => {
    const form = e.target;
    if (e.defaultPrevented) return;
    e.preventDefault();
    const method = (form.getAttribute('method') || 'GET').toUpperCase();
    const action = local(form.getAttribute('action') || here) || here;
    const data = new URLSearchParams(new FormData(form, e.submitter));
    if (method === 'GET') {
      const url = new URL(action, 'http://localhost');
      url.search = data.toString();
      go('GET', url.pathname + url.search);
    } else {
      go(method, action, 'application/x-www-form-urlencoded', data.toString());
    }
  });
  // fetch() to the app gets its answer from a run of the app.
  const realFetch = window.fetch.bind(window);
  const waiting = new Map();
  let next = 0;
  addEventListener('message', e => {
    const reply = e.data && e.data.__rv_fetch_reply;
    if (!reply || !waiting.has(reply.id)) return;
    const { resolve, reject } = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.error) return reject(new TypeError(reply.error));
    const bytes = Uint8Array.from(atob(reply.body), c => c.charCodeAt(0));
    resolve(new Response(bytes, { status: reply.status, headers: reply.headers }));
  });
  window.fetch = async (input, init = {}) => {
    const request = new Request(input, init);
    const path = local(typeof input === 'string' ? input : request.url);
    if (path === null) return realFetch(input, init);
    const headers = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    const body = ['GET', 'HEAD'].includes(request.method) ? '' : await request.text();
    const id = ++next;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      parent.postMessage({ __rv_fetch: { id, method: request.method, path, headers, body } }, '*');
    });
  };
})();<\/script>`;

const STATUS_TEXT: Record<number, string> = {
  200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved', 302: 'Found', 303: 'See Other', 304: 'Not Modified',
  307: 'Temporary Redirect', 308: 'Permanent Redirect', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 419: 'Page Expired', 422: 'Unprocessable', 500: 'Server Error',
};

/**
 * Finds the workspace file a page asks for (stylesheets, scripts, SVG): frameworks serve them from public/ or
 * static/ folders, so try those too.
 */
function assetLookup(files: CodeFile[]) {
  const byName = new Map(files.map(f => [f.name, f.content]));
  return (ref: string) => {
    const path = appPath(ref, '/');
    if (path === null) return undefined;
    const clean = decodeURIComponent(path.split(/[?#]/)[0]!).replace(/^\/+/, '');
    if (!clean) return undefined;
    for (const candidate of [clean, `public/${clean}`, `static/${clean}`]) if (byName.has(candidate)) return byName.get(candidate);
    // Django and Flask apps keep their static files in <app>/static/…
    const stripped = clean.replace(/^static\//, '');
    const match = files.find(f => f.name.endsWith(`/static/${stripped}`));
    return match?.content;
  };
}

function prettyJson(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function ServerPreview(props: ServerPreviewProps) {
  const [address, setAddress] = createSignal('/');
  const [typed, setTyped] = createSignal('/');
  const [shown, setShown] = createSignal<Shown | null>(null);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal('');
  const [history, setHistory] = createSignal<{ list: string[]; at: number }>({ list: ['/'], at: 0 });
  const cookies = new Map<string, string>();
  let frame: HTMLIFrameElement | undefined;

  const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const keepCookies = (res: HttpResponse) => {
    for (const [name, value] of res.headers) {
      if (name.toLowerCase() !== 'set-cookie') continue;
      const [pair, ...attrs] = value.split(';');
      const at = pair!.indexOf('=');
      if (at < 1) continue;
      const key = pair!.slice(0, at).trim();
      const expired = attrs.some(a => /^\s*max-age\s*=\s*(0|-)/i.test(a)) ||
        attrs.some(a => /^\s*expires\s*=/i.test(a) && Date.parse(a.split('=').slice(1).join('=')) < Date.now());
      if (expired) cookies.delete(key);
      else cookies.set(key, pair!.slice(at + 1).trim());
    }
  };

  /** Runs one request, logging it; returns the response or null when the app gave none. */
  const send = async (method: string, path: string, headers: Record<string, string>, body: string) => {
    const started = Date.now();
    const result = await runCode({
      ...props.code,
      request: { method, path, headers: { ...headers, ...(cookies.size ? { cookie: cookieHeader() } : {}) }, body },
    });
    for (const line of result.run.stdout.split('\n')) if (line.trim()) props.onLog({ level: 'log', text: line });
    for (const line of result.run.stderr.split('\n')) if (line.trim()) props.onLog({ level: 'error', text: line });
    const res = result.response ?? null;
    if (res) keepCookies(res);
    const killed = result.run.signal === 'SIGKILL' || result.run.code === 137;
    props.onLog({
      level: res && res.status < 400 ? 'info' : 'warn',
      text: `${method} ${path} → ${res ? `${res.status} ${STATUS_TEXT[res.status] ?? ''}`.trim() : killed ? 'stopped: time or memory limit' : 'no response'} · ${Date.now() - started} ms`,
    });
    return { res, ms: Date.now() - started, killed };
  };

  /** Loads a page into the preview, following redirects like a browser. */
  const open = async (method: string, path: string, type?: string, body?: string, push = true) => {
    setPending(true);
    setError('');
    try {
      let [m, p, t, b] = [method, path, type, body];
      for (let hop = 0; hop < 6; hop++) {
        const { res, ms, killed } = await send(m, p, t ? { 'content-type': t } : {}, b ? encode(b) : '');
        if (!res) {
          setShown(null);
          setError(killed ? 'The app was stopped: it took too long or used too much memory.' : 'The app did not answer. Its error is in the console below.');
          break;
        }
        const location = header(res, 'location');
        if (res.status >= 300 && res.status < 400 && location) {
          const next = appPath(location, p);
          if (next !== null) {
            // After a POST, a redirect is followed with GET, as browsers do.
            if (res.status !== 307 && res.status !== 308) [m, t, b] = ['GET', undefined, undefined];
            p = next;
            continue;
          }
        }
        const contentType = header(res, 'content-type');
        const text = decode(res.body);
        const html = /html/i.test(contentType) || (!contentType && /^\s*</.test(text));
        const files = props.code.files;
        const doc = html
          ? injectBridge(inlineAssets({ name: 'index.html', content: text }, files, text, assetLookup(files)), NAV_BRIDGE(p))
          : null;
        setShown({ path: p, status: res.status, type: contentType, body: text, doc, ms });
        setAddress(p);
        setTyped(p);
        if (push) {
          const h = history();
          if (h.list[h.at] !== p) {
            const list = [...h.list.slice(0, h.at + 1), p];
            setHistory({ list, at: list.length - 1 });
          }
        }
        break;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };

  const reload = () => void open('GET', address(), undefined, undefined, false);
  exposeHandle(props.ref, { reload });

  onMount(() => {
    // The first page loads by itself.
    void open('GET', '/', undefined, undefined, false);

    // Messages from the page: navigation, fetch() calls and console output.
    const listen = async (e: MessageEvent) => {
      if (!frame || e.source !== frame.contentWindow) return;
      const data = e.data;
      if (data?.__runverse) return props.onLog({ level: data.level, text: String(data.text) });
      if (data?.__rv_nav) {
        const { method, path, type, body } = data.__rv_nav;
        return void open(method, path, type, body);
      }
      if (data?.__rv_fetch) {
        const { id, method, path, headers, body } = data.__rv_fetch;
        const target = frame.contentWindow;
        const reply = (msg: object) => target?.postMessage({ __rv_fetch_reply: { id, ...msg } }, '*');
        try {
          const { res } = await send(method, path, headers, body ? encode(body) : '');
          if (!res) return reply({ error: 'The app did not answer.' });
          reply({ status: res.status, headers: res.headers.filter(h => h[0].toLowerCase() !== 'set-cookie'), body: res.body });
        } catch (err) {
          reply({ error: err instanceof Error ? err.message : String(err) });
        }
      }
    };
    addEventListener('message', listen);
    onCleanup(() => removeEventListener('message', listen));
  });

  const move = (step: number) => {
    const h = history();
    const at = h.at + step;
    if (at < 0 || at >= h.list.length) return;
    setHistory({ ...h, at });
    void open('GET', h.list[at]!, undefined, undefined, false);
  };

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    const path = appPath(typed().trim() || '/', '/');
    if (path !== null) void open('GET', path);
  };

  const text = () => {
    const s = shown();
    if (!s) return '';
    return /json/i.test(s.type) ? prettyJson(s.body) : s.body;
  };

  return (
    <div class="server-preview">
      <form class="address-bar" onSubmit={submit}>
        <button type="button" class="address-action" aria-label="Back" title="Back" disabled={history().at === 0 || pending()} onClick={() => move(-1)}>
          <ChevronLeftIcon />
        </button>
        <button
          type="button" class="address-action" aria-label="Forward" title="Forward"
          disabled={history().at >= history().list.length - 1 || pending()} onClick={() => move(1)}
        ><ChevronRightIcon /></button>
        <button type="button" class="address-action" aria-label="Reload" title="Reload (Ctrl+Enter)" disabled={pending()} onClick={reload}>
          <RotateCwIcon />
        </button>
        <label class="address-field">
          <span class="muted" aria-hidden="true">localhost</span>
          <input value={typed()} onInput={e => setTyped(e.currentTarget.value)} aria-label="Address" spellcheck={false} autocomplete="off" />
        </label>
        <Show when={!pending() && shown()}>{s => (
          <span class="address-status" title={`${s().ms} ms`}><span class={`lp-dot ${s().status < 400 ? 'ok' : 'bad'}`} />{s().status}</span>
        )}</Show>
        <Show when={pending()}><Loader2Icon class="address-spinner spin" aria-label="Loading" /></Show>
      </form>
      <div class="server-preview-body">
        <Switch fallback={<pre class="server-preview-text">{text()}</pre>}>
          <Match when={error()}><pre class="server-preview-text danger-text">{error()}</pre></Match>
          <Match when={!shown()}><pre class="server-preview-text muted">Starting the app…</pre></Match>
          <Match when={shown()?.doc != null}>
            <iframe
              ref={frame}
              class="preview-frame"
              title="Preview"
              // No allow-same-origin: the page can't reach Runverse's cookies or storage.
              sandbox="allow-scripts allow-modals allow-forms allow-popups"
              srcdoc={shown()?.doc ?? ''}
            />
          </Match>
        </Switch>
      </div>
    </div>
  );
}
