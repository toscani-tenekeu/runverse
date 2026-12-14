import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type Accessor, type Setter } from 'solid-js';
import { BrushCleaningIcon, ChevronDownIcon, InfoIcon, Maximize2Icon, Minimize2Icon, PlusIcon, Trash2Icon } from 'lucide-solid';
import { toast } from '@/components/ui';
import { runTerminal, type CodeFile } from './api';
import { PanelAction } from './workbench/PanelAction';
import { TermHead, TermSessions } from './workbench/TermSessions';
import './workspace.css';

interface Line { kind: 'cmd' | 'out' | 'err' | 'info'; text: string }

/** One terminal session: its own output, folder, command history and prompt. Sessions keep running when hidden. */
interface Session {
  key: number;
  title: string;
  lines: Accessor<Line[]>; setLines: Setter<Line[]>;
  cwd: Accessor<string>; setCwd: Setter<string>;
  input: Accessor<string>; setInput: Setter<string>;
  running: Accessor<boolean>; setRunning: Setter<boolean>;
  history: string[];
  cursor: number;
}

function newSession(key: number): Session {
  const [lines, setLines] = createSignal<Line[]>([]);
  const [cwd, setCwd] = createSignal('');
  const [input, setInput] = createSignal('');
  const [running, setRunning] = createSignal(false);
  return { key, title: `bash ${key}`, lines, setLines, cwd, setCwd, input, setInput, running, setRunning, history: [], cursor: 0 };
}

const MAX_LINES = 2000;
const MAX_OUTPUT = 64 * 1024;
const clip = (text: string) => (text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) + '\n… output cut off' : text);

// Floating layers (dialogs, the palette, menus, popovers, toasts): focus moving into one doesn't mean the person
// left the terminal.
const POPUP = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],.command,[data-popper-positioner],.toaster';
const isTyping = (el: Element | null) =>
  !!el && (!!el.closest('.cm-editor') || el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));

export interface TerminalProps {
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  files: CodeFile[];
  folders: string[];
  available: boolean; // Bash, or the backend framework, is installed on the server
  /** A backend framework's commands (php artisan, python manage.py…) run in its own package. */
  framework?: { id: string; hint: string };
  /** Changes when a run starts or finishes, so the terminal can take the keyboard back if it was in use. */
  runTick?: number;
}

/** Command lines that run each command in the server sandbox, with a copy of the workspace files. Several
 *  sessions can be open; the list on the right switches between them, like VS Code. */
export function Terminal(props: TerminalProps) {
  let nextKey = 1;
  const [sessions, setSessions] = createSignal<Session[]>([newSession(nextKey++)]);
  const [activeKey, setActiveKey] = createSignal(1);
  const cur = () => sessions().find(s => s.key === activeKey()) ?? sessions()[0];
  const lines = () => cur().lines();
  const input = () => cur().input();
  const setInput = (v: string | ((prev: string) => string)) => cur().setInput(v);
  const running = () => cur().running();
  const [showInfo, setShowInfo] = createSignal(false);
  let section!: HTMLElement;
  let scroller!: HTMLDivElement;
  let field: HTMLInputElement | undefined;
  let atBottom = true;
  // True while the terminal is where the person types: set when its field gets focus, cleared when focus moves
  // to another part of the page (not when it moves into a dialog or menu opened from here).
  let owned = false;

  const focusField = () => {
    if (!field || !props.visible || !props.available) return;
    if (document.activeElement !== field) field.focus({ preventScroll: true });
  };

  const push = (s: Session, add: Line[]) => s.setLines(l => [...l, ...add].slice(-MAX_LINES));
  const clear = () => cur().setLines([]);

  const addSession = () => {
    const s = newSession(nextKey++);
    setSessions(list => [...list, s]);
    owned = true;
    select(s.key);
  };
  const select = (key: number) => {
    setActiveKey(key);
    atBottom = true;
    requestAnimationFrame(() => { toBottom(); if (owned) focusField(); });
  };
  // Killing the last session starts a fresh one and hides the panel, like VS Code.
  const killSession = (key: number) => {
    const list = sessions();
    const i = list.findIndex(s => s.key === key);
    if (i < 0) return;
    if (list.length === 1) {
      const s = newSession(nextKey++);
      setSessions([s]);
      setActiveKey(s.key);
      props.onClose();
      return;
    }
    const rest = list.filter(s => s.key !== key);
    setSessions(rest);
    if (key === activeKey()) select(rest[Math.min(i, rest.length - 1)].key);
  };

  // Follow new output, but leave the view alone when the person scrolled up to read.
  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
  createEffect(on([lines, running], () => { if (atBottom) toBottom(); }));
  createEffect(on(() => props.visible, v => { if (v) { atBottom = true; toBottom(); } }));

  // Opening (or switching to) the terminal hands it the keyboard; hiding it gives the keyboard back to the code.
  createEffect(on(() => [props.visible, props.available] as const, ([visible, available]) => {
    if (visible && available) { owned = true; focusField(); return; }
    if (!visible && section.contains(document.activeElement)) {
      owned = false;
      document.querySelector<HTMLElement>('.cm-content')?.focus();
    }
  }));

  // A command finished: the field is writable again, keep typing in it.
  createEffect(on(running, r => { if (!r && owned) focusField(); }, { defer: true }));

  // The program run (Run / Ctrl+Enter) started or finished: take the keyboard back if the terminal was in use,
  // but never from the code editor or another field.
  createEffect(on(() => props.runTick, tick => {
    if (tick === undefined) return;
    const t = setTimeout(() => {
      const el = document.activeElement;
      if (!owned || (isTyping(el) && !section.contains(el)) || document.querySelector('[role="dialog"]')) return;
      focusField();
    }, 0);
    onCleanup(() => clearTimeout(t));
  }));

  onMount(() => {
    // Shortcuts from other panels arrive as an event: the command is put on the prompt, ready to run with Enter.
    const onRun = (e: Event) => {
      const command = (e as CustomEvent<string>).detail;
      if (!command) return;
      setInput(command);
      requestAnimationFrame(() => field?.focus());
    };
    // Panel resized (dragged, maximized, window resized): keep the prompt in view.
    const ro = new ResizeObserver(() => { if (atBottom) toBottom(); });
    ro.observe(scroller);

    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Element;
      if (section.contains(t)) owned = true;
      // Buttons (Run, toolbar) don't take the terminal's place; the code, a field, a file or a tab do.
      else if (!t.closest?.(POPUP) && (isTyping(t) || t.closest?.('[role="treeitem"],[role="tab"],[role="tree"]'))) owned = false;
    };
    // A dialog or the palette closed and left focus nowhere: give it back to the terminal if it came from here.
    const restore = () => setTimeout(() => {
      const el = document.activeElement;
      if (!owned || (el && el !== document.body) || document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
      focusField();
    }, 0);
    const portals = new MutationObserver(records => { if (records.some(r => r.removedNodes.length)) restore(); });
    portals.observe(document.body, { childList: true });
    // Typing while the terminal is in use but its field isn't focused (after selecting output, after a header
    // button): send the keys to the field instead of losing them.
    const onKey = (e: KeyboardEvent) => {
      if (!owned || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el === field || (el && el !== document.body && !section.contains(el))) return;
      if (el && el !== document.body && /^(Enter| )$/.test(e.key) && el.matches('button')) return; // pressing a focused button
      const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
      const paste = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v';
      if (printable || paste || e.key === 'Enter' || e.key === 'Backspace' || e.key === 'ArrowUp' || e.key === 'ArrowDown') focusField();
    };
    addEventListener('rv-terminal-run', onRun);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      removeEventListener('rv-terminal-run', onRun);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKey, true);
      portals.disconnect();
      ro.disconnect();
    });
  });

  const promptOf = (s: Session) => `~${s.cwd() ? '/' + s.cwd() : ''}`;
  const prompt = () => promptOf(cur());

  // The command runs in the session it was typed in, even if another session is shown before it finishes.
  const submit = async () => {
    const s = cur();
    const command = s.input().trim();
    if (!command || s.running()) return;
    s.setInput('');
    s.history = [...s.history.filter(h => h !== command), command].slice(-100);
    s.cursor = s.history.length;
    atBottom = true;
    if (command === 'clear') return s.setLines([]);
    push(s, [{ kind: 'cmd', text: `${promptOf(s)} $ ${command}` }]);
    s.setRunning(true);
    try {
      const r = await runTerminal({ files: props.files, folders: props.folders, cwd: s.cwd(), command, language: props.framework?.id });
      const add: Line[] = [];
      if (r.stdout) add.push({ kind: 'out', text: clip(r.stdout) });
      if (r.stderr) add.push({ kind: 'err', text: clip(r.stderr) });
      if (r.signal) add.push({ kind: 'info', text: `Stopped: time or memory limit reached (${r.signal})` });
      else if (r.code) add.push({ kind: 'info', text: `exit ${r.code}` });
      push(s, add);
      s.setCwd(r.cwd);
    } catch (e) {
      push(s, [{ kind: 'err', text: e instanceof Error ? e.message : 'The command could not run.' }]);
    } finally {
      s.setRunning(false);
    }
  };

  // The text selected inside the terminal (output or the command field), or '' when there is none.
  const selectedText = () => {
    const sel = getSelection();
    if (sel && sel.toString() && section.contains(sel.anchorNode)) return sel.toString();
    const f = field;
    return f && f.selectionStart !== f.selectionEnd ? f.value.slice(f.selectionStart ?? 0, f.selectionEnd ?? 0) : '';
  };

  const copyText = (text: string) => {
    navigator.clipboard?.writeText(text).then(() => toast('Copied', { duration: 1200 })).catch(() => {});
  };

  const copySelection = () => {
    const text = selectedText();
    if (text) copyText(text);
    return !!text;
  };

  // Copy on select: finishing a selection in the output copies it, once per selection. Auto-focus is not touched
  // here, so selecting text is never interrupted.
  let lastCopied = '';
  const onMouseUp = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const sel = getSelection();
    const text = sel?.toString() ?? '';
    if (!text) { lastCopied = ''; return; }
    if (text === lastCopied || !section.contains(sel?.anchorNode ?? null)) return;
    lastCopied = text;
    copyText(text);
  };

  // Right-click: copy the selection if there is one, otherwise paste the clipboard into the command field.
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    if (copySelection() || running()) return;
    navigator.clipboard?.readText().then(text => {
      if (!text) return;
      owned = true;
      setInput(v => v + text.replace(/\r?\n/g, ' '));
      focusField();
    }).catch(() => {});
  };

  const onFieldKey = (e: KeyboardEvent) => {
    const k = e.key.toLowerCase();
    if (e.key === 'Enter') { e.preventDefault(); void submit(); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const s = cur();
      s.cursor = Math.max(0, s.cursor - 1);
      s.setInput(s.history[s.cursor] ?? '');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const s = cur();
      s.cursor = Math.min(s.history.length, s.cursor + 1);
      s.setInput(s.history[s.cursor] ?? '');
    } else if (e.ctrlKey && !e.shiftKey && k === 'l') { e.preventDefault(); clear(); }
  };

  // A click anywhere in the panel (header, padding, empty space) puts the cursor in the field, unless the person
  // is selecting output to copy or used a control that keeps focus.
  const onPanelClick = (e: MouseEvent) => {
    const t = e.target as Element;
    if (getSelection()?.toString()) return;
    if (t.closest('[data-keep-focus], a, input, textarea')) return;
    owned = true;
    focusField();
  };

  // Ctrl+C and Ctrl+Shift+C copy when there is a selection (Ctrl+Shift+C opens DevTools otherwise). Without a
  // selection, Ctrl+C keeps its normal behaviour.
  return (
    <section
      ref={section} class="terminal" aria-label="Terminal" onClick={onPanelClick}
      onMouseUp={onMouseUp} onContextMenu={onContextMenu}
      onKeyDown={e => { if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'c' && copySelection()) e.preventDefault(); }}
    >
      <TermHead
        actions={<>
          <PanelAction label="New terminal" onClick={addSession}><PlusIcon /></PanelAction>
          <PanelAction label="Clear (Ctrl+L)" onClick={clear}><BrushCleaningIcon /></PanelAction>
          <PanelAction label="Kill terminal" onClick={() => killSession(activeKey())}><Trash2Icon /></PanelAction>
          <PanelAction label={props.maximized ? 'Restore panel size' : 'Maximize panel'} onClick={() => props.onMaximize()}>
            <Show when={props.maximized} fallback={<Maximize2Icon />}><Minimize2Icon /></Show>
          </PanelAction>
          <PanelAction label="About this terminal" pressed={showInfo()} onClick={() => setShowInfo(v => !v)}><InfoIcon /></PanelAction>
          <PanelAction label="Hide terminal (Ctrl+`)" keepFocus onClick={() => props.onClose()}><ChevronDownIcon /></PanelAction>
        </>}
      >
        <span class="terminal-cwd">{prompt()}</span>
        <span class="terminal-status" aria-live="polite">
          <span class={`lp-dot ${!props.available ? 'bad' : running() ? 'busy' : 'ok'}`} />
          {!props.available ? 'Unavailable' : running() ? 'Running' : 'Ready'}
        </span>
      </TermHead>
      <Show when={showInfo()}>
        <div class="terminal-info">
          <p>Each command runs in a sandbox with a copy of your files. There is no network, and files a command creates or changes are not saved back to the editor.</p>
          <p>The + button opens another session, with its own folder and history. Up and Down go through earlier commands. Ctrl+L clears. Selecting output copies it; Ctrl+C, Ctrl+Shift+C or right-click also copy the selection. Right-click without a selection pastes into the command.</p>
          <Show when={props.framework}>{fw => <p>{fw().hint}</p>}</Show>
        </div>
      </Show>
      <div class="term-main">
      <div
        ref={scroller} class="terminal-body"
        onScroll={e => { const s = e.currentTarget; atBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 24; }}
      >
        <For each={lines()}>{l => <pre class={`terminal-line is-${l.kind}`}>{l.text}</pre>}</For>
        <Show
          when={props.available}
          fallback={<pre class="terminal-line is-err">The terminal needs Bash, which is not installed on this server. Run ./scripts/languages.sh bash</pre>}
        >
          <label class="terminal-prompt">
            <span class="terminal-ps">{prompt()} $</span>
            {/* readOnly, not disabled, while a command runs: a disabled field drops focus. */}
            <input
              ref={field} value={input()} onInput={e => setInput(e.currentTarget.value)} onKeyDown={onFieldKey}
              readOnly={running()} aria-busy={running()} spellcheck={false} autocomplete="off" autocapitalize="off"
              aria-label="Command" placeholder={running() ? 'Running…' : undefined} class="terminal-input"
            />
          </label>
        </Show>
      </div>
      <Show when={sessions().length > 1}>
        <TermSessions
          items={sessions().map(s => ({ key: s.key, title: s.title, busy: s.running() }))}
          active={activeKey()} onSelect={k => { owned = true; select(k); }} onClose={killSession}
        />
      </Show>
      </div>
    </section>
  );
}
