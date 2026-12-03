import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { ChevronDown, Info, Maximize2, Minimize2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { runTerminal, type CodeFile } from './api';
import { PanelAction } from './workbench/PanelAction';
import { cn } from '@/lib/utils';

interface Line { kind: 'cmd' | 'out' | 'err' | 'info'; text: string }

const MAX_LINES = 2000;
const MAX_OUTPUT = 64 * 1024;
const clip = (text: string) => (text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) + '\n… output cut off' : text);

const LINE_CLASS: Record<Line['kind'], string> = {
  cmd: 'text-foreground font-semibold',
  out: 'text-foreground',
  err: 'text-destructive',
  info: 'text-helper',
};

// Floating layers (dialogs, the palette, menus, toasts): focus moving into one doesn't mean the person left the terminal.
const POPUP = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[cmdk-root],[data-radix-popper-content-wrapper],[data-sonner-toaster]';
const isTyping = (el: Element | null) =>
  !!el && (el.closest('.cm-editor') || el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));

interface Props {
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  files: CodeFile[];
  folders: string[];
  available: boolean; // Bash, or the backend framework, is installed on the server
  // A backend framework's commands (php artisan, python manage.py…) run in its own package.
  framework?: { id: string; hint: string };
  // Changes when a run starts or finishes, so the terminal can take the keyboard back if it was in use.
  runTick?: number;
}

// A command line that runs each command in the server sandbox, with a copy of the workspace files.
export function Terminal({ visible, maximized, onMaximize, onClose, files, folders, available, framework, runTick }: Props) {
  const [lines, setLines] = useState<Line[]>([]);
  const [showInfo, setShowInfo] = useState(false);
  const [cwd, setCwd] = useState('');
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const history = useRef<string[]>([]);
  const cursor = useRef(0);
  const section = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const atBottom = useRef(true);
  // True while the terminal is where the person types: set when its field gets focus, cleared when
  // focus moves to another part of the page (not when it moves into a dialog or menu opened from here).
  const owned = useRef(false);
  const live = useRef({ visible, available });
  live.current = { visible, available };

  // Shortcuts from other panels (the Databases panel's "php artisan migrate"…) arrive as an event: the command
  // is put on the prompt, ready to run with Enter.
  useEffect(() => {
    const onRun = (e: Event) => {
      const command = (e as CustomEvent<string>).detail;
      if (!command) return;
      setInput(command);
      requestAnimationFrame(() => field.current?.focus());
    };
    addEventListener('rv-terminal-run', onRun);
    return () => removeEventListener('rv-terminal-run', onRun);
  }, []);

  const focusField = () => {
    const el = field.current;
    if (!el || !live.current.visible || !live.current.available) return;
    if (document.activeElement !== el) el.focus({ preventScroll: true });
  };

  const push = (add: Line[]) => setLines(l => [...l, ...add].slice(-MAX_LINES));

  // Follow new output, but leave the view alone when the person scrolled up to read.
  const toBottom = () => { const s = scroller.current; if (s) s.scrollTop = s.scrollHeight; };
  useEffect(() => { if (atBottom.current) toBottom(); }, [lines, running]);
  useEffect(() => { if (visible) { atBottom.current = true; toBottom(); } }, [visible]);
  // Panel resized (dragged, maximized, window resized): keep the prompt in view.
  useEffect(() => {
    const s = scroller.current;
    if (!s) return;
    const ro = new ResizeObserver(() => { if (atBottom.current) toBottom(); });
    ro.observe(s);
    return () => ro.disconnect();
  }, []);

  // Opening (or switching to) the terminal hands it the keyboard; hiding it gives the keyboard back to the code.
  useEffect(() => {
    if (visible && available) { owned.current = true; focusField(); return; }
    if (!visible && section.current?.contains(document.activeElement)) {
      owned.current = false;
      document.querySelector<HTMLElement>('.cm-content')?.focus();
    }
  }, [visible, available]);

  // A command finished: the field is writable again, keep typing in it.
  useEffect(() => { if (!running && owned.current) focusField(); }, [running]);

  // The program run (Run / Ctrl+Enter) started or finished: take the keyboard back if the terminal was
  // in use, but never from the code editor or another field.
  useEffect(() => {
    if (runTick === undefined) return;
    const t = setTimeout(() => {
      const el = document.activeElement;
      if (!owned.current || isTyping(el) && !section.current?.contains(el) || document.querySelector('[role="dialog"]')) return;
      focusField();
    }, 0);
    return () => clearTimeout(t);
  }, [runTick]);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Element;
      if (section.current?.contains(t)) owned.current = true;
      // Buttons (Run, toolbar) don't take the terminal's place; the code, a field, a file or a tab do.
      else if (!t.closest?.(POPUP) && (isTyping(t) || t.closest?.('[role="treeitem"],[role="tab"],[role="tree"]'))) owned.current = false;
    };
    // A dialog or the palette closed and left focus nowhere: give it back to the terminal if it came from here.
    const restore = () => setTimeout(() => {
      const el = document.activeElement;
      if (!owned.current || (el && el !== document.body) || document.querySelector('[role="dialog"],[role="alertdialog"]')) return;
      focusField();
    }, 0);
    const portals = new MutationObserver(records => { if (records.some(r => r.removedNodes.length)) restore(); });
    portals.observe(document.body, { childList: true });
    // Typing while the terminal is in use but its field isn't focused (after selecting output, after a
    // header button): send the keys to the field instead of losing them.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!owned.current || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el === field.current || (el && el !== document.body && !section.current?.contains(el))) return;
      if (el && el !== document.body && /^(Enter| )$/.test(e.key) && el.matches('button')) return; // pressing a focused button
      const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
      const paste = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v';
      if (printable || paste || e.key === 'Enter' || e.key === 'Backspace' || e.key === 'ArrowUp' || e.key === 'ArrowDown') focusField();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKey, true);
      portals.disconnect();
    };
  }, []);

  const prompt = `~${cwd ? '/' + cwd : ''}`;

  const submit = async () => {
    const command = input.trim();
    if (!command || running) return;
    setInput('');
    history.current = [...history.current.filter(h => h !== command), command].slice(-100);
    cursor.current = history.current.length;
    atBottom.current = true;
    if (command === 'clear') return setLines([]);
    push([{ kind: 'cmd', text: `${prompt} $ ${command}` }]);
    setRunning(true);
    try {
      const r = await runTerminal({ files, folders, cwd, command, language: framework?.id });
      const add: Line[] = [];
      if (r.stdout) add.push({ kind: 'out', text: clip(r.stdout) });
      if (r.stderr) add.push({ kind: 'err', text: clip(r.stderr) });
      if (r.signal) add.push({ kind: 'info', text: `Stopped: time or memory limit reached (${r.signal})` });
      else if (r.code) add.push({ kind: 'info', text: `exit ${r.code}` });
      push(add);
      setCwd(r.cwd);
    } catch (e) {
      push([{ kind: 'err', text: e instanceof Error ? e.message : 'The command could not run.' }]);
    } finally {
      setRunning(false);
    }
  };

  // The text selected inside the terminal (output or the command field), or '' when there is none.
  const selectedText = () => {
    const sel = getSelection();
    if (sel && sel.toString() && section.current?.contains(sel.anchorNode)) return sel.toString();
    const f = field.current;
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

  // Copy on select: finishing a selection in the output copies it, once per selection. Auto-focus is not
  // touched here, so selecting text is never interrupted.
  const lastCopied = useRef('');
  const onMouseUp = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const sel = getSelection();
    const text = sel?.toString() ?? '';
    if (!text) { lastCopied.current = ''; return; }
    if (text === lastCopied.current || !section.current?.contains(sel?.anchorNode ?? null)) return;
    lastCopied.current = text;
    copyText(text);
  };

  // Right-click: copy the selection if there is one, otherwise paste the clipboard into the command field.
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    if (copySelection() || running) return;
    navigator.clipboard?.readText().then(text => {
      if (!text) return;
      owned.current = true;
      setInput(v => v + text.replace(/\r?\n/g, ' '));
      focusField();
    }).catch(() => {});
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const k = e.key.toLowerCase();
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      cursor.current = Math.max(0, cursor.current - 1);
      setInput(history.current[cursor.current] ?? '');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      cursor.current = Math.min(history.current.length, cursor.current + 1);
      setInput(history.current[cursor.current] ?? '');
    } else if (e.ctrlKey && !e.shiftKey && k === 'l') { e.preventDefault(); setLines([]); }
  };

  // A click anywhere in the panel (header, padding, empty space) puts the cursor in the field,
  // unless the person is selecting output to copy or used a control that keeps focus.
  const onPanelClick = (e: MouseEvent) => {
    const t = e.target as Element;
    if (getSelection()?.toString()) return;
    if (t.closest('[data-keep-focus], a, input, textarea')) return;
    owned.current = true;
    focusField();
  };

  // Ctrl+C and Ctrl+Shift+C copy when there is a selection (Ctrl+Shift+C opens DevTools otherwise).
  // Without a selection, Ctrl+C keeps its normal behaviour.
  return (
    <section
      ref={section} className="bg-background flex h-full min-h-0 flex-col" aria-label="Terminal" onClick={onPanelClick}
      onMouseUp={onMouseUp} onContextMenu={onContextMenu}
      onKeyDown={e => { if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'c' && copySelection()) e.preventDefault(); }}
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3">
        <span className="text-foreground relative flex h-full items-center text-xs font-semibold">
          Terminal
          <span aria-hidden="true" className="bg-brand absolute inset-x-0 -bottom-px h-0.5" />
        </span>
        <span className="text-helper truncate font-mono text-xs">{prompt}</span>
        <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs" aria-live="polite">
          <span className={cn('lp-dot', !available ? 'bad' : running ? 'busy' : 'ok')} />
          {!available ? 'Unavailable' : running ? 'Running' : 'Ready'}
        </span>
        <span className="flex-1" />
        <PanelAction label="Clear (Ctrl+L)" onClick={() => setLines([])}><Trash2 /></PanelAction>
        <PanelAction label={maximized ? 'Restore panel size' : 'Maximize panel'} onClick={onMaximize}>{maximized ? <Minimize2 /> : <Maximize2 />}</PanelAction>
        <PanelAction label="About this terminal" pressed={showInfo} onClick={() => setShowInfo(v => !v)}><Info /></PanelAction>
        <PanelAction label="Hide terminal (Ctrl+`)" keepFocus onClick={onClose}><ChevronDown /></PanelAction>
      </div>
      {showInfo && (
        <div className="text-muted-foreground bg-layer mx-3 mt-2 space-y-1 rounded-md border px-3 py-2 text-xs">
          <p>Each command runs in a sandbox with a copy of your files. There is no network, and files a command creates or changes are not saved back to the editor.</p>
          <p>Up and Down go through earlier commands. Ctrl+L clears. Selecting output copies it; Ctrl+C, Ctrl+Shift+C or right-click also copy the selection. Right-click without a selection pastes into the command.</p>
          {framework && <p>{framework.hint}</p>}
        </div>
      )}
      <div
        ref={scroller}
        className="min-h-0 flex-1 cursor-text overflow-y-auto px-3 py-2 font-mono text-[12.5px] leading-[1.55]"
        onScroll={e => { const s = e.currentTarget; atBottom.current = s.scrollHeight - s.scrollTop - s.clientHeight < 24; }}
      >
        {lines.map((l, i) => <pre key={i} className={cn('break-words whitespace-pre-wrap', LINE_CLASS[l.kind])}>{l.text}</pre>)}
        {available ? (
          <label className="flex items-center gap-2">
            <span className="text-ok shrink-0">{prompt} $</span>
            {/* readOnly, not disabled, while a command runs: a disabled field drops focus. */}
            <input
              ref={field} value={input} onChange={e => setInput(e.target.value)} onKeyDown={onKey}
              readOnly={running} aria-busy={running} spellCheck={false} autoComplete="off" autoCapitalize="off" aria-label="Command"
              placeholder={running ? 'Running…' : undefined}
              className="placeholder:text-helper caret-brand min-w-0 flex-1 bg-transparent outline-none"
            />
          </label>
        ) : (
          <pre className="text-destructive whitespace-pre-wrap">The terminal needs Bash, which is not installed on this server. Run ./scripts/languages.sh bash</pre>
        )}
      </div>
    </section>
  );
}
