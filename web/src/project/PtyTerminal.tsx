// Real shells in the workspace (a PTY over a WebSocket), several at once, shown with xterm.js.
// Focus and copy behave like the snippet terminal: it takes the keyboard when shown, gives it back to
// the code when hidden, copies on select, right-click copies the selection or pastes, Ctrl+C copies
// when there is a selection (and interrupts the program when there isn't).
import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createStore, produce } from 'solid-js/store';
import { ChevronDownIcon, Maximize2Icon, Minimize2Icon, PlusIcon, ServerIcon, Trash2Icon } from 'lucide-solid';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { toast } from '@/components/ui';
import { cx, exposeHandle, type HandleRef } from '@/lib/utils';
import { isDark } from '../theme';
import { PanelAction } from '../workbench/PanelAction';
import { TermHead, TermSessions } from '../workbench/TermSessions';
import { terminalUrl } from './api';
import './project.css';

const POPUP = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],.popover,.toaster';
const isTyping = (el: Element | null) =>
  !!el && !el.closest('.xterm') && (el.closest('.cm-editor') || el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));

/** CSS colour (any syntax) -> #rrggbb, which xterm understands. */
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
  const dark = isDark();
  return {
    background: cssColor('--bg', dark ? '#161616' : '#ffffff'),
    foreground: cssColor('--text', dark ? '#f4f4f4' : '#161616'),
    cursor: cssColor('--brand', '#0f62fe'),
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

export interface PtyTerminalProps {
  workspaceId: string;
  enabled: boolean; // the owner, with the workspace started
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  onActivity: () => void; // output arrived: files may have changed
  /** Controls shown above the "dev server" tab (status, Stop/Restart, settings). */
  devBar?: JSX.Element;
  ref?: HandleRef<PtyTerminalHandle>;
}

export function PtyTerminal(props: PtyTerminalProps) {
  const id = props.workspaceId;
  const [sessions, setSessions] = createStore<Session[]>(stored(id));
  const [active, setActive] = createSignal(sessions[0]?.key ?? 0);
  let nextKey = Math.max(0, ...sessions.map(s => s.key)) + 1;
  createEffect(() => store(id, sessions.map(s => ({ ...s }))));
  const pending = new Map<number, string>(); // command to type once a new shell is ready
  const handles = new Map<number, ShellHandle>();
  let section!: HTMLElement;
  let owned = false;

  const add = (command?: string) => {
    const key = nextKey++;
    if (command) pending.set(key, command);
    setSessions(sessions.length, { key, title: `bash ${key}` });
    setActive(key);
  };
  const showDev = (focus = true) => {
    const dev = sessions.find(s => s.view === 'dev');
    if (dev) { if (focus) setActive(dev.key); return; }
    const key = nextKey++;
    const first = !sessions.length;
    setSessions(sessions.length, { key, title: 'dev server', view: 'dev' });
    if (focus || first) setActive(key);
  };
  const close = (key: number) => {
    handles.get(key)?.hangUp();
    setSessions(list => list.filter(x => x.key !== key));
    if (key === active()) setActive(sessions.at(-1)?.key ?? 0);
  };
  const patch = (key: number, change: Partial<Session>) =>
    setSessions(produce(list => { const s = list.find(x => x.key === key); if (s) Object.assign(s, change); }));

  // The first terminal opens by itself once the workspace runs.
  createEffect(on([() => props.enabled, () => props.visible], ([enabled, visible]) => {
    if (enabled && visible && !sessions.some(s => !s.view)) add();
  }));

  const put = (command: string) => {
    // Commands go to a shell, never to the dev server's log.
    const cur = sessions.find(s => s.key === active());
    const target = cur && !cur.view ? cur.key : sessions.find(s => !s.view)?.key;
    if (target !== undefined && target !== active()) setActive(target);
    const h = target !== undefined ? handles.get(target) : undefined;
    if (h) { h.send(command); h.focus(); owned = true; } else add(command);
  };
  exposeHandle(props.ref, { run: command => put(command + '\r'), type: put, showDev });

  // Shortcuts from other panels (the Databases panel's "php artisan migrate"…) arrive as an event:
  // the command is put on the prompt, ready to run with Enter.
  const onRun = (e: Event) => { const c = (e as CustomEvent<string>).detail; if (c) put(c); };
  addEventListener('rv-terminal-run', onRun);
  onCleanup(() => removeEventListener('rv-terminal-run', onRun));

  const focusActive = () => { if (props.visible) handles.get(active())?.focus(); };

  createEffect(on([() => props.visible, () => props.enabled], ([visible, enabled]) => {
    if (visible && enabled) { owned = true; setTimeout(focusActive, 0); return; }
    if (!visible && section.contains(document.activeElement)) {
      owned = false;
      document.querySelector<HTMLElement>('.cm-content')?.focus();
    }
  }));
  createEffect(on(active, () => { if (owned) setTimeout(focusActive, 0); }, { defer: true }));

  onMount(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Element;
      if (section.contains(t)) owned = true;
      else if (!t.closest?.(POPUP) && (isTyping(t) || t.closest?.('[role="treeitem"],[role="tab"],[role="tree"]'))) owned = false;
    };
    const restore = () => setTimeout(() => {
      const el = document.activeElement;
      if (!owned || (el && el !== document.body) || document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
      focusActive();
    }, 0);
    // A popup (menu, dialog) closed: give the keyboard back to the shell if it had it.
    const portals = new MutationObserver(records => { if (records.some(r => r.removedNodes.length)) restore(); });
    portals.observe(document.body, { childList: true });
    // Typing while the terminal is in use but focus is on the page itself (after a header button): send it there.
    const onKey = (e: KeyboardEvent) => {
      if (!owned || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el && el !== document.body && !section.contains(el)) return;
      if (el?.closest('.xterm')) return;
      if (el && el !== document.body && /^(Enter| )$/.test(e.key) && el.matches('button')) return;
      if (e.key.length === 1 || ['Enter', 'Backspace', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) focusActive();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKey, true);
      portals.disconnect();
    });
  });

  const activeIsDev = () => sessions.find(s => s.key === active())?.view === 'dev';

  return (
    <section ref={section} class="pty" aria-label="Terminal">
      <TermHead
        actions={<>
          <Show when={props.enabled}><PanelAction label="New terminal" onClick={() => add()}><PlusIcon /></PanelAction></Show>
          <Show when={sessions.length}>
            <PanelAction label={activeIsDev() ? 'Stop following the dev server log' : 'Kill terminal'} onClick={() => close(active())}><Trash2Icon /></PanelAction>
          </Show>
          <PanelAction label={props.maximized ? 'Restore panel size' : 'Maximize panel'} onClick={props.onMaximize}>
            <Show when={props.maximized} fallback={<Maximize2Icon />}><Minimize2Icon /></Show>
          </PanelAction>
          <PanelAction label="Hide terminal (Ctrl+`)" keepFocus onClick={props.onClose}><ChevronDownIcon /></PanelAction>
        </>}
      >
        <Show when={sessions.length === 1}><span class="pty-title">{sessions[0].title}</span></Show>
      </TermHead>
      <Show when={props.enabled && props.devBar && activeIsDev()}>{props.devBar}</Show>
      <div class="term-main">
      <div class="pty-body">
        <Show when={props.enabled} fallback={<p class="muted pty-note">The terminal works once the workspace is running.</p>}>
          <For each={sessions}>{s => (
            <Shell
              workspaceId={id} shown={s.key === active() && props.visible} sid={s.sid} view={s.view}
              onSession={sid => patch(s.key, { sid })}
              onReady={h => {
                handles.set(s.key, h);
                const cmd = pending.get(s.key);
                if (cmd) { pending.delete(s.key); setTimeout(() => h.send(cmd), 300); }
              }}
              onGone={() => handles.delete(s.key)}
              onTitle={title => { if (!s.view) patch(s.key, { title }); }}
              onActivity={() => props.onActivity()}
            />
          )}</For>
        </Show>
      </div>
      <Show when={sessions.length > 1}>
        <TermSessions
          items={sessions.map(s => ({ key: s.key, title: s.title, icon: s.view === 'dev' ? <ServerIcon /> : undefined }))}
          active={active()} onSelect={k => { owned = true; setActive(k); }} onClose={close}
        />
      </Show>
      </div>
    </section>
  );
}

function Shell(props: {
  workspaceId: string; shown: boolean; sid?: string; view?: 'dev';
  onSession: (sid: string) => void;
  onReady: (h: ShellHandle) => void;
  onGone: () => void;
  onTitle: (t: string) => void;
  onActivity: () => void;
}) {
  let host!: HTMLDivElement;
  let fit: FitAddon | undefined;
  let session = props.sid;
  const view = props.view;

  onMount(() => {
    const term = new XTerm({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'ui-monospace, monospace',
      fontSize: 13, lineHeight: 1.25, cursorBlink: true, scrollback: 5000, allowProposedApi: true, theme: themeNow(),
    });
    const fitter = new FitAddon();
    fit = fitter;
    term.loadAddon(fitter);
    term.loadAddon(new WebLinksAddon());
    term.open(host);
    const refit = () => { try { fitter.fit(); } catch { /* hidden or not laid out */ } };
    refit();
    // xterm measures the cell width once: measure again when the web font has arrived.
    const family = term.options.fontFamily!;
    let disposed = false;
    document.fonts.load(`13px ${family}`).then(() => {
      if (disposed) return;
      term.options.fontFamily = 'monospace';
      term.options.fontFamily = family;
      refit();
    }).catch(() => {});

    let ws: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let ended = false;
    const enc = new TextEncoder();
    const send = (s: string) => { if (ws?.readyState === WebSocket.OPEN) ws.send(enc.encode(s)); };
    const connect = () => {
      ended = false;
      ws = new WebSocket(terminalUrl(props.workspaceId, term.cols, term.rows, view) + (session ? `&session=${session}` : ''));
      ws.binaryType = 'arraybuffer';
      let activity: ReturnType<typeof setTimeout> | undefined;
      ws.onmessage = e => {
        if (typeof e.data === 'string') {
          try {
            const msg = JSON.parse(e.data);
            if (msg.type === 'error') term.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
            if (msg.type === 'session' && msg.id !== session) { session = msg.id; props.onSession(msg.id); }
            if (msg.type === 'exit') session = undefined;
          } catch { /* ignore */ }
          return;
        }
        term.write(new Uint8Array(e.data as ArrayBuffer));
        clearTimeout(activity);
        activity = setTimeout(() => props.onActivity(), 700);
      };
      ws.onopen = () => {
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping' })), 30_000);
        props.onReady({
          focus: () => term.focus(), send,
          hangUp: () => { ended = true; if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'close' })); },
        });
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (ended) return;
        ended = true;
        props.onGone();
        term.write(view === 'dev'
          ? '\r\n\x1b[2m[Not following the dev server log. Press Enter to follow it again.]\x1b[0m\r\n'
          : '\r\n\x1b[2m[The shell ended. Press Enter to start a new one.]\x1b[0m\r\n');
      };
    };
    connect();

    term.onData(d => {
      if (ended) { if (d === '\r') { term.reset(); session = undefined; connect(); } return; }
      send(d);
    });
    term.onResize(({ cols, rows }) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols, rows })); });
    term.onTitleChange(t => props.onTitle(t.replace(/^.*@workspace:\s*/, '').slice(0, 30) || 'bash'));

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
    host.addEventListener('mouseup', onMouseUp);
    host.addEventListener('contextmenu', onContext);

    const ro = new ResizeObserver(() => { if (host.offsetWidth > 0) refit(); });
    ro.observe(host);
    createEffect(on(isDark, () => { term.options.theme = themeNow(); }, { defer: true }));

    onCleanup(() => {
      ended = true;
      disposed = true;
      ro.disconnect();
      host.removeEventListener('mouseup', onMouseUp);
      host.removeEventListener('contextmenu', onContext);
      clearInterval(ping);
      ws?.close();
      props.onGone();
      term.dispose();
    });
  });

  createEffect(on(() => props.shown, shown => { if (shown) setTimeout(() => { try { fit?.fit(); } catch { /* */ } }, 0); }));

  // Padding sits on the outer box: the fit addon measures the parent of the terminal including its
  // padding, so padding on that parent gave one row too many and the panel overflowed.
  return (
    <div class={cx('pty-shell', !props.shown && 'is-hidden')}>
      <div ref={host} class="pty-host" />
    </div>
  );
}
