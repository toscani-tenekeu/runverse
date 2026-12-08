import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Maximize2, Minimize2, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { cn } from '@/lib/utils';
import { PanelAction } from '../workbench/PanelAction';
import { terminalUrl } from './api';

// Real shells in the workspace (a PTY over a WebSocket), several at once, shown with xterm.js.
// Focus and copy behave like the snippet terminal: it takes the keyboard when shown, gives it back to
// the code when hidden, copies on select, right-click copies the selection or pastes, Ctrl+C copies
// when there is a selection (and interrupts the program when there isn't).

const POPUP = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[cmdk-root],[data-radix-popper-content-wrapper],[data-sonner-toaster]';
const isTyping = (el: Element | null) =>
  !!el && !el.closest('.xterm') && (el.closest('.cm-editor') || el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));

/** CSS colour (any syntax, oklch included) -> #rrggbb, which xterm understands. */
function cssColor(varName: string, fallback: string) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  if (!v) return fallback;
  const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!c) return fallback;
  c.fillStyle = fallback; c.fillStyle = v; c.fillRect(0, 0, 1, 1);
  const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map(x => x.toString(16).padStart(2, '0')).join('')}`;
}
const themeNow = () => {
  const dark = document.documentElement.classList.contains('dark');
  return {
    background: cssColor('--background', dark ? '#16181d' : '#ffffff'),
    foreground: cssColor('--foreground', dark ? '#e6e6e6' : '#1f2328'),
    cursor: cssColor('--primary', '#f2b630'),
    selectionBackground: 'rgba(242,182,48,.35)',
    ...(dark ? {} : { black: '#1f2328', brightBlack: '#57606a', yellow: '#9a6700', brightYellow: '#7d4e00', white: '#6e7781', brightWhite: '#8c959f' }),
  };
};

// view 'dev': the "dev server" tab, which follows the background dev server's log (closing it leaves the server running).
interface Session { key: number; title: string; sid?: string; view?: 'dev' }
// Shells survive a page reload for a couple of minutes: remember which ones this tab had.
const stored = (id: string): Session[] => { try { return JSON.parse(sessionStorage.getItem(`rv-terms-${id}`) ?? '[]'); } catch { return []; } };
const store = (id: string, list: Session[]) => { try { sessionStorage.setItem(`rv-terms-${id}`, JSON.stringify(list)); } catch { /* not kept */ } };

interface ShellHandle { focus: () => void; send: (s: string) => void; hangUp: () => void }

export interface PtyTerminalHandle {
  /** Types a command into the active terminal (opening one if needed) and runs it. */
  run: (command: string) => void;
  /** Puts a command on the prompt without running it (Enter runs it). */
  type: (command: string) => void;
  /** Shows the "dev server" tab (opening it if needed). `focus`: also activate it. */
  showDev: (focus?: boolean) => void;
}

interface Props {
  workspaceId: string;
  enabled: boolean; // the owner, with the workspace started
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  onActivity: () => void; // output arrived: files may have changed
  /** Controls shown above the "dev server" tab (status, Stop/Restart, settings). */
  devBar?: ReactNode;
}

export const PtyTerminal = forwardRef<PtyTerminalHandle, Props>(function PtyTerminal(
  { workspaceId, enabled, visible, maximized, onMaximize, onClose, onActivity, devBar }, ref,
) {
  const [sessions, setSessions] = useState<Session[]>(() => stored(workspaceId));
  const [active, setActive] = useState(() => sessions[0]?.key ?? 0);
  const nextKey = useRef(Math.max(0, ...sessions.map(s => s.key)) + 1);
  useEffect(() => { store(workspaceId, sessions); }, [workspaceId, sessions]);
  const pending = useRef(new Map<number, string>()); // command to type once a new shell is ready
  const handles = useRef(new Map<number, ShellHandle>());
  const section = useRef<HTMLElement>(null);
  const owned = useRef(false);
  const live = useRef({ visible, enabled, active });
  live.current = { visible, enabled, active };

  const add = (command?: string) => {
    const key = nextKey.current++;
    if (command) pending.current.set(key, command);
    setSessions(s => [...s, { key, title: `bash ${key}` }]);
    setActive(key);
  };
  const showDev = (focus = true) => {
    const dev = sessions.find(s => s.view === 'dev');
    if (dev) { if (focus) setActive(dev.key); return; }
    const key = nextKey.current++;
    setSessions(s => [...s, { key, title: 'dev server', view: 'dev' }]);
    if (focus || !sessions.length) setActive(key);
  };
  const close = (key: number) => setSessions(s => {
    handles.current.get(key)?.hangUp();
    const rest = s.filter(x => x.key !== key);
    if (key === live.current.active) setActive(rest.at(-1)?.key ?? 0);
    return rest;
  });

  // The first terminal opens by itself once the workspace runs.
  useEffect(() => { if (enabled && visible && !sessions.some(s => !s.view)) add(); }, [enabled, visible]); // eslint-disable-line react-hooks/exhaustive-deps

  const put = (command: string) => {
    // Commands go to a shell, never to the dev server's log.
    const cur = sessions.find(s => s.key === live.current.active);
    const target = cur && !cur.view ? cur.key : sessions.find(s => !s.view)?.key;
    if (target !== undefined && target !== live.current.active) setActive(target);
    const h = target !== undefined ? handles.current.get(target) : undefined;
    if (h) { h.send(command); h.focus(); owned.current = true; } else add(command);
  };
  useImperativeHandle(ref, () => ({ run: command => put(command + '\r'), type: put, showDev }));
  // Shortcuts from other panels (the Databases panel's "php artisan migrate"…) arrive as an event:
  // the command is put on the prompt, ready to run with Enter.
  useEffect(() => {
    const onRun = (e: Event) => { const c = (e as CustomEvent<string>).detail; if (c) put(c); };
    addEventListener('rv-terminal-run', onRun);
    return () => removeEventListener('rv-terminal-run', onRun);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const focusActive = () => {
    if (!live.current.visible) return;
    handles.current.get(live.current.active)?.focus();
  };

  useEffect(() => {
    if (visible && enabled) { owned.current = true; setTimeout(focusActive, 0); return; }
    if (!visible && section.current?.contains(document.activeElement)) {
      owned.current = false;
      document.querySelector<HTMLElement>('.cm-content')?.focus();
    }
  }, [visible, enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (owned.current) setTimeout(focusActive, 0); }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Element;
      if (section.current?.contains(t)) owned.current = true;
      else if (!t.closest?.(POPUP) && (isTyping(t) || t.closest?.('[role="treeitem"],[role="tab"],[role="tree"]'))) owned.current = false;
    };
    const restore = () => setTimeout(() => {
      const el = document.activeElement;
      if (!owned.current || (el && el !== document.body) || document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
      focusActive();
    }, 0);
    const portals = new MutationObserver(records => { if (records.some(r => r.removedNodes.length)) restore(); });
    portals.observe(document.body, { childList: true });
    // Typing while the terminal is in use but focus is on the page itself (after a header button): send it there.
    const onKey = (e: KeyboardEvent) => {
      if (!owned.current || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el && el !== document.body && !section.current?.contains(el)) return;
      if (el?.closest('.xterm')) return;
      if (el && el !== document.body && /^(Enter| )$/.test(e.key) && el.matches('button')) return;
      if (e.key.length === 1 || ['Enter', 'Backspace', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) focusActive();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('focusin', onFocusIn); document.removeEventListener('keydown', onKey, true); portals.disconnect(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section ref={section} className="bg-background flex h-full min-h-0 flex-col" aria-label="Terminal">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b pr-2 pl-1" role="tablist" aria-label="Terminals">
        {sessions.map(s => (
          <span key={s.key} className={cn('group/t relative flex h-full items-center text-xs', s.key === active ? 'text-foreground font-semibold' : 'text-muted-foreground')}>
            <button type="button" role="tab" aria-selected={s.key === active} onClick={() => { owned.current = true; setActive(s.key); }} className="h-full px-2.5 outline-none focus-visible:outline-2 focus-visible:outline-(--focus)">{s.title}</button>
            <button type="button" aria-label={`Close ${s.title}`} onClick={() => close(s.key)} className="hover:bg-layer-hover mr-1 inline-flex size-4 items-center justify-center rounded-sm opacity-0 group-hover/t:opacity-80 focus-visible:opacity-100"><X className="size-3" /></button>
            {s.key === active && <span aria-hidden="true" className="bg-brand absolute inset-x-0 -bottom-px h-0.5" />}
          </span>
        ))}
        {enabled && <PanelAction label="New terminal" onClick={() => add()}><Plus /></PanelAction>}
        <span className="flex-1" />
        <PanelAction label={maximized ? 'Restore panel size' : 'Maximize panel'} onClick={onMaximize}>{maximized ? <Minimize2 /> : <Maximize2 />}</PanelAction>
        <PanelAction label="Hide terminal (Ctrl+`)" keepFocus onClick={onClose}><ChevronDown /></PanelAction>
      </div>
      {enabled && devBar && sessions.find(s => s.key === active)?.view === 'dev' && devBar}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!enabled && (
          <p className="text-muted-foreground p-4 text-sm">The terminal works once the workspace is running.</p>
        )}
        {enabled && sessions.map(s => (
          <Shell
            key={s.key} workspaceId={workspaceId} shown={s.key === active && visible} sid={s.sid} view={s.view}
            onSession={sid => setSessions(list => list.map(x => (x.key === s.key ? { ...x, sid } : x)))}
            onReady={h => {
              handles.current.set(s.key, h);
              const cmd = pending.current.get(s.key);
              if (cmd) { pending.current.delete(s.key); setTimeout(() => h.send(cmd), 300); }
            }}
            onGone={() => handles.current.delete(s.key)}
            onTitle={title => { if (!s.view) setSessions(list => list.map(x => (x.key === s.key ? { ...x, title } : x))); }}
            onActivity={onActivity}
          />
        ))}
      </div>
    </section>
  );
});

function Shell({ workspaceId, shown, sid, view, onSession, onReady, onGone, onTitle, onActivity }: {
  workspaceId: string; shown: boolean; sid?: string; view?: 'dev';
  onSession: (sid: string) => void;
  onReady: (h: ShellHandle) => void;
  onGone: () => void;
  onTitle: (t: string) => void;
  onActivity: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const cb = useRef({ onReady, onGone, onTitle, onActivity, onSession });
  cb.current = { onReady, onGone, onTitle, onActivity, onSession };
  const session = useRef(sid);

  useEffect(() => {
    const term = new XTerm({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'ui-monospace, monospace',
      fontSize: 13, lineHeight: 1.25, cursorBlink: true, scrollback: 5000, allowProposedApi: true, theme: themeNow(),
    });
    const fit = new FitAddon();
    fitRef.current = fit;
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host.current!);
    try { fit.fit(); } catch { /* hidden */ }
    // xterm measures the cell width once: measure again when the web font has arrived.
    const family = term.options.fontFamily!;
    let disposed = false;
    document.fonts.load(`13px ${family}`).then(() => {
      if (disposed) return;
      term.options.fontFamily = 'monospace';
      term.options.fontFamily = family;
      try { fit.fit(); } catch { /* hidden */ }
    }).catch(() => {});

    let ws: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let ended = false;
    const enc = new TextEncoder();
    const send = (s: string) => { if (ws?.readyState === WebSocket.OPEN) ws.send(enc.encode(s)); };
    const connect = () => {
      ended = false;
      ws = new WebSocket(terminalUrl(workspaceId, term.cols, term.rows, view) + (session.current ? `&session=${session.current}` : ''));
      ws.binaryType = 'arraybuffer';
      let activity: ReturnType<typeof setTimeout> | undefined;
      ws.onmessage = e => {
        if (typeof e.data === 'string') {
          try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'error') term.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
            if (msg.type === 'session') {
              if (msg.id !== session.current) { session.current = msg.id; cb.current.onSession(msg.id); }
            }
            if (msg.type === 'exit') session.current = undefined;
          } catch { /* ignore */ }
          return;
        }
        term.write(new Uint8Array(e.data as ArrayBuffer));
        clearTimeout(activity);
        activity = setTimeout(() => cb.current.onActivity(), 700);
      };
      ws.onopen = () => {
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping' })), 30_000);
        cb.current.onReady({
          focus: () => term.focus(), send,
          hangUp: () => { ended = true; if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'close' })); },
        });
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (ended) return;
        ended = true;
        cb.current.onGone();
        term.write(view === 'dev'
          ? '\r\n\x1b[2m[Not following the dev server log. Press Enter to follow it again.]\x1b[0m\r\n'
          : '\r\n\x1b[2m[The shell ended. Press Enter to start a new one.]\x1b[0m\r\n');
      };
    };
    connect();

    term.onData(d => {
      if (ended) { if (d === '\r') { term.reset(); session.current = undefined; connect(); } return; }
      send(d);
    });
    term.onResize(({ cols, rows }) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols, rows })); });
    term.onTitleChange(t => cb.current.onTitle(t.replace(/^.*@workspace:\s*/, '').slice(0, 30) || 'bash'));

    // Copy on select (once per selection), and the clipboard keys.
    let lastCopied = '';
    const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast('Copied', { duration: 1200 })).catch(() => {});
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const text = term.getSelection();
      if (!text) { lastCopied = ''; return; }
      if (text !== lastCopied) { lastCopied = text; copy(text); }
    };
    const paste = () => navigator.clipboard?.readText().then(t => { if (t) term.paste(t); }).catch(() => {});
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      const text = term.getSelection();
      if (text) copy(text); else paste();
      term.focus();
    };
    term.attachCustomKeyEventHandler(e => {
      if (e.type !== 'keydown') return true;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'c' && term.hasSelection()) { copy(term.getSelection()); term.clearSelection(); e.preventDefault(); return false; }
      if (e.ctrlKey && e.shiftKey && k === 'c') { e.preventDefault(); return false; }
      if ((e.ctrlKey || e.metaKey) && k === 'v') return false; // the browser's paste event delivers it
      if (e.ctrlKey && e.key === '`') return false; // toggles the panel
      return true;
    });
    const el = host.current!;
    el.addEventListener('mouseup', onMouseUp);
    el.addEventListener('contextmenu', onContext);

    const ro = new ResizeObserver(() => { if (el.offsetWidth > 0) { try { fit.fit(); } catch { /* not laid out */ } } });
    ro.observe(el);
    const themeObs = new MutationObserver(() => { term.options.theme = themeNow(); });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    return () => {
      ended = true;
      disposed = true;
      ro.disconnect();
      themeObs.disconnect();
      el.removeEventListener('mouseup', onMouseUp);
      el.removeEventListener('contextmenu', onContext);
      clearInterval(ping);
      ws?.close();
      cb.current.onGone();
      term.dispose();
    };
  }, [workspaceId]);

  useEffect(() => { if (shown) setTimeout(() => { try { fitRef.current?.fit(); } catch { /* */ } }, 0); }, [shown]);

  // Padding sits on the outer box: the fit addon measures the parent of the terminal including its
  // padding, so padding on that parent gave one row too many, the panel overflowed, and on systems
  // with classic scrollbars the scrollbar came and went in a loop (the panel edges shook).
  return (
    <div className={cn('absolute inset-0 overflow-hidden py-1 pl-2', !shown && 'invisible')}>
      <div ref={host} className="h-full w-full" />
    </div>
  );
}
