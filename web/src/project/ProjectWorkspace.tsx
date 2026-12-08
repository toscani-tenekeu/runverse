import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  Code2, Copy, Database, KeyRound, Download, ExternalLink, LayoutGrid, Loader2, Moon, PanelBottom, Play, Power, RefreshCw, RotateCcw, Settings as SettingsIcon,
  Square, Sun, Trash2,
} from 'lucide-react';
import { load } from '../storage';
import { useDefaultLayout, useGroupRef, usePanelRef } from 'react-resizable-panels';
import { toast } from 'sonner';
import { CodeEditor } from '../CodeEditor';
import { Breadcrumbs, EditorTabs } from '../EditorTabs';
import type { FileTab } from '../Explorer';
import { useDialog } from '../Dialog';
import { forgetLink, linkUrl, rememberLink, updateLink, type SharedLink } from '../links';
import { modeForFile } from '../modes';
import { useEditorPrefs } from '../prefs';
import { SettingsDialog, formatDate } from '../Settings';
import { useTheme } from '../theme';
import { ActivityButton, GitHubLink, LayoutToggles, Logo, StatusButton, TitleAction } from '../Workspace';
import { LanguagePicker } from '../workbench/LanguagePicker';
import { languagesQuery } from '../api';
import { mod } from '../workbench/keys';
import { PanelAction } from '../workbench/PanelAction';
import { Button } from '@/components/ui/button';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { cn } from '@/lib/utils';
import {
  ApiError, deleteWorkspace, leaveQueue, type QueuePlace, devAction, forkWorkspace, getDev, getPorts, getWorkspaceInfo, previewFor, readFile, workspaceAction, writeFile, zipUrl,
  type DevInfo, type WorkspaceInfo,
} from './api';
import { DevServerDialog, ExtendDialog, RecoveryKeyDialog, timeLeft } from './ProjectDialogs';
import { ProjectExplorer } from './ProjectExplorer';
import { DatabasePanel } from '../db/DatabasePanel';
import { PtyTerminal, type PtyTerminalHandle } from './PtyTerminal';
import { recentlyActive } from '../limits/client';
import { AccountBadge } from '../account/AccountBadge';
import { ACCOUNT_URL } from '../account/account';
import { WaitingBanner, waitForSlot } from '../limits/WaitingRoom';

// A project workspace: the real project on the server, a real shell, and the dev server in the preview.

interface OpenFile { path: string; content: string; saved: string; binary: boolean; loading: boolean; error?: string }
type Status = 'stopped' | 'starting' | 'queued' | 'running' | 'busy' | 'error';

const storage = { getItem: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, setItem: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* not kept */ } } };
// EditorTabs marks its first file as the entry file; projects have none, so the list starts with a blank.
const NO_ENTRY: FileTab = { key: '\0', name: '', content: '' };

export function ProjectWorkspace({ id }: { id: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const dialog = useDialog();
  const prefs = useEditorPrefs();
  const { dark, setTheme } = useTheme();
  const info = useQuery({ queryKey: ['workspace', id], queryFn: () => getWorkspaceInfo(id), staleTime: Infinity, retry: 1 });
  if (info.isPending) return <Centered><Loader2 className="size-5 animate-spin" /> Opening the workspace…</Centered>;
  if (info.error) return <Centered>{info.error.message}</Centered>;
  return <Project info={info.data} {...{ qc, navigate, dialog, prefs, dark, setTheme }} />;
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="bg-chrome text-muted-foreground flex h-svh items-center justify-center gap-2 text-sm">{children}</div>;
}

function Project({ info, navigate, dialog, prefs, dark, setTheme }: {
  info: WorkspaceInfo; qc: ReturnType<typeof useQueryClient>; navigate: ReturnType<typeof useNavigate>; dialog: ReturnType<typeof useDialog>;
  prefs: ReturnType<typeof useEditorPrefs>; dark: boolean; setTheme: (t: 'light' | 'dark') => void;
}) {
  const { id, owner, template } = info;
  const [status, setStatus] = useState<Status>(info.running ? 'running' : 'stopped');
  const [statusText, setStatusText] = useState('');
  /** The tank is empty (hosted plans): the banner links to the account page. */
  const [fuelOut, setFuelOut] = useState(false);
  const [files, setFiles] = useState<OpenFile[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dbOpen, setDbOpen] = useState(false);
  const { data: languages = [] } = useQuery(languagesQuery);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const terminal = useRef<PtyTerminalHandle>(null);
  const [expiresAt, setExpiresAt] = useState(info.expiresAt);
  const [extendOpen, setExtendOpen] = useState(false);
  const [devOpen, setDevOpen] = useState(false);
  // The owner's link in this browser: "last opened" for My projects, and the recovery key shown once.
  const [myLink] = useState(() => (load<SharedLink[]>('rv-links') ?? []).find(l => l.id === id));
  const [keyOpen, setKeyOpen] = useState(() => !!(owner && myLink && !myLink.keyShown));
  useEffect(() => { if (owner) updateLink(id, { openedAt: Date.now(), expiresAt: info.expiresAt }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const current = files.find(f => f.path === active) ?? null;
  const dirty = files.filter(f => f.content !== f.saved);

  // ---- Workspace container ----
  const [place, setPlace] = useState<QueuePlace | null>(null);
  const waiting = useRef<AbortController | null>(null);
  useEffect(() => () => waiting.current?.abort(), []);
  const start = useCallback(async () => {
    if (!owner) return;
    setStatus('starting');
    try {
      const r = await workspaceAction(id, 'start');
      if (r.queued) {
        // Every slot is taken: wait in line; the server starts the project when its turn comes.
        setPlace({ position: r.position ?? 1, waiting: r.waiting ?? 1, etaSeconds: r.etaSeconds ?? 60 });
        setStatus('queued');
        waiting.current?.abort();
        const ctl = new AbortController();
        waiting.current = ctl;
        const ok = await waitForSlot(id, setPlace, ctl.signal);
        if (ctl.signal.aborted) return;
        setPlace(null);
        if (!ok) { setStatus('stopped'); setStatusText('You left the line. Your files are kept.'); return; }
      }
      setStatus('running');
    } catch (e) {
      const fuel = e instanceof ApiError && e.limit === 'fuel';
      setFuelOut(fuel);
      setStatus(fuel ? 'stopped' : e instanceof ApiError && e.busy ? 'busy' : 'error');
      setStatusText(e instanceof Error ? e.message : 'The workspace could not start.');
    }
  }, [id, owner]);
  useEffect(() => { if (owner && !info.running) void start(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A visible editor counts as activity; the server stops workspaces nobody looks at.
  useEffect(() => {
    if (!owner) return;
    const t = setInterval(async () => {
      if (document.visibilityState !== 'visible' || status !== 'running') return;
      // An open tab nobody touches doesn't keep the workspace awake (others may be waiting for a slot).
      const r = await workspaceAction(id, 'heartbeat', recentlyActive()).catch(() => null);
      if (r && !r.running) {
        setStatus('stopped');
        setFuelOut(r.stoppedFor === 'fuel');
        setStatusText(r.stoppedFor === 'fuel' && r.message ? r.message : 'Stopped after a while without activity (sooner when Runverse is busy). Your files are kept.');
      }
    }, 60_000);
    return () => clearInterval(t);
  }, [id, owner, status, info.idleMinutes]);

  const leave = async () => {
    waiting.current?.abort();
    await leaveQueue(id).catch(() => {});
    setPlace(null); setStatus('stopped'); setStatusText('You left the line. Your files are kept.');
  };
  const stop = async () => { await workspaceAction(id, 'stop').catch(() => {}); setStatus('stopped'); setStatusText('Stopped. Your files are kept.'); };
  const restart = async () => {
    setStatus('starting');
    try { await workspaceAction(id, 'restart'); setStatus('running'); } catch (e) { setStatus('error'); setStatusText(e instanceof Error ? e.message : 'Restart failed.'); }
  };

  // ---- Dev server (runs in the background under a supervisor; "Start on open" restarts it with the workspace) ----
  const [dev, setDev] = useState<DevInfo | null>(null);
  const refreshDev = useCallback(async () => {
    if (!owner) return null;
    const d = await getDev(id).catch(() => null);
    if (d) setDev(d);
    return d;
  }, [id, owner]);
  useEffect(() => {
    if (status !== 'running' || !owner) return;
    let first = true;
    const check = async () => {
      const d = await refreshDev();
      // Started with the workspace: show its log in the "dev server" tab.
      if (first && d && (d.autostart || d.state !== 'stopped')) terminal.current?.showDev(d.autostart);
      first = false;
    };
    void check();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void refreshDev(); }, 10_000);
    return () => clearInterval(t);
  }, [status, owner, refreshDev]);
  const devDo = async (action: 'start' | 'stop' | 'restart') => {
    if (action !== 'stop') { termPanel.current?.expand(); terminal.current?.showDev(); }
    try {
      const r = await devAction(id, action);
      setDev(d => (d ? { ...d, ...r } : d));
    } catch (e) { toast(e instanceof Error ? e.message : 'That did not work.'); }
  };

  // ---- Files ----
  const open = useCallback(async (path: string) => {
    setActive(path);
    if (files.some(f => f.path === path)) return;
    setFiles(fs => [...fs, { path, content: '', saved: '', binary: false, loading: true }]);
    try {
      const f = await readFile(id, path);
      setFiles(fs => fs.map(x => (x.path === path ? { ...x, content: f.content ?? '', saved: f.content ?? '', binary: f.binary, loading: false } : x)));
    } catch (e) {
      setFiles(fs => fs.map(x => (x.path === path ? { ...x, loading: false, error: e instanceof Error ? e.message : 'Could not open it.' } : x)));
    }
  }, [files, id]);

  useEffect(() => { void open(template.open); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useCallback(async (path?: string) => {
    if (!owner) return;
    const targets = files.filter(f => (path ? f.path === path : true) && f.content !== f.saved && !f.binary && !f.error);
    if (!targets.length) return;
    setSaving(true);
    try {
      for (const f of targets) {
        await writeFile(id, f.path, f.content);
        setFiles(fs => fs.map(x => (x.path === f.path ? { ...x, saved: f.content } : x)));
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }, [files, id, owner]);

  // Saved automatically a moment after typing stops (Ctrl+S saves right away).
  useEffect(() => {
    if (!owner || !dirty.length) return;
    const t = setTimeout(() => void save(), 1000);
    return () => clearTimeout(t);
  }, [files, owner]); // eslint-disable-line react-hooks/exhaustive-deps

  // Terminal output (a generator, git checkout, a formatter) may change open files: reload the ones not being edited.
  const reloadClean = useCallback(async () => {
    const f = files.find(x => x.path === active);
    if (!f || f.loading || f.content !== f.saved || f.binary) return;
    const fresh = await readFile(id, f.path).catch(() => null);
    if (fresh && fresh.content !== null && fresh.content !== f.saved) {
      setFiles(fs => fs.map(x => (x.path === f.path && x.content === x.saved ? { ...x, content: fresh.content!, saved: fresh.content! } : x)));
    }
  }, [files, active, id]);
  useEffect(() => { void reloadClean(); }, [tick, active]); // eslint-disable-line react-hooks/exhaustive-deps

  const closeTab = (path: string) => {
    const f = files.find(x => x.path === path);
    if (f && f.content !== f.saved) void save(path);
    const rest = files.filter(x => x.path !== path);
    setFiles(rest);
    if (active === path) setActive(rest.at(-1)?.path ?? null);
  };
  const onMoved = (from: string, to: string) => {
    const move = (p: string) => (p === from || p.startsWith(from + '/') ? to + p.slice(from.length) : p);
    setFiles(fs => fs.map(f => ({ ...f, path: move(f.path) })));
    setActive(a => (a ? move(a) : a));
  };
  const onDeleted = (path: string) => {
    const gone = (p: string) => p === path || p.startsWith(path + '/');
    setFiles(fs => fs.filter(f => !gone(f.path)));
    setActive(a => (a && gone(a) ? null : a));
  };

  // ---- Preview ----
  const [port, setPort] = useState<number | null>(template.port ?? null);
  const [ports, setPorts] = useState<number[]>([]);
  const [previewPath, setPreviewPath] = useState('/');
  const [previewKey, setPreviewKey] = useState(0);
  useEffect(() => {
    // Stopped: nothing listens any more, so the dev server is "new" again when the workspace comes back
    // (the preview then reloads by itself).
    if (status !== 'running') { setPorts([]); return; }
    let alive = true;
    const poll = async () => {
      const r = await getPorts(id).catch(() => null);
      if (!alive || !r) return;
      setPorts(prev => {
        const added = r.ports.filter(p => !prev.includes(p));
        // A dev server just started: show it (and reload, it was showing "nothing is running").
        if (added.length) {
          setPort(cur => (cur && r.ports.includes(cur) ? cur : added[0]));
          setPreviewKey(k => k + 1);
        }
        return r.ports;
      });
    };
    void poll();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void poll(); }, 3000);
    return () => { alive = false; clearInterval(t); };
  }, [id, status]);
  const previewSrc = port ? previewFor(info, port) + (previewPath.startsWith('/') ? previewPath : '/' + previewPath) : '';

  // ---- Panels ----
  const filesPanel = usePanelRef();
  const sidePanel = usePanelRef();
  const termPanel = usePanelRef();
  const centerGroup = useGroupRef();
  const mainLayout = useDefaultLayout({ id: 'rv-project-main', storage });
  const centerLayout = useDefaultLayout({ id: 'rv-project-center', storage });
  const [filesOpen, setFilesOpen] = useState(true);
  const [sideOpen, setSideOpen] = useState(true);
  const [termOpen, setTermOpen] = useState(true);
  const [termMax, setTermMax] = useState(false);
  const beforeMax = useRef<Record<string, number> | null>(null);
  const toggle = (p: typeof filesPanel) => { const x = p.current; if (!x) return; if (x.isCollapsed()) x.expand(); else x.collapse(); };
  const maximizeTerminal = () => {
    const g = centerGroup.current;
    if (!g) return;
    if (termMax && beforeMax.current) { g.setLayout(beforeMax.current); beforeMax.current = null; setTermMax(false); return; }
    beforeMax.current = g.getLayout();
    termPanel.current?.expand();
    g.setLayout({ editor: 0, terminal: 100 });
    setTermMax(true);
  };

  const keys = useRef({ save, toggleTerm: () => toggle(termPanel), toggleFiles: () => toggle(filesPanel), toggleSide: () => toggle(sidePanel) });
  keys.current = { save, toggleTerm: () => toggle(termPanel), toggleFiles: () => toggle(filesPanel), toggleSide: () => toggle(sidePanel) };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === '`') { e.preventDefault(); keys.current.toggleTerm(); return; }
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      const k = e.key.toLowerCase();
      if (k === 's') { e.preventDefault(); void keys.current.save(); }
      else if (k === 'b') { e.preventDefault(); keys.current.toggleFiles(); }
      else if (k === '\\') { e.preventDefault(); keys.current.toggleSide(); }
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, []);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.length) e.preventDefault(); };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty.length]);

  // ---- Actions ----
  const copyLink = () => navigator.clipboard?.writeText(linkUrl(id)).then(() => toast('Link copied')).catch(() => {});
  const makeCopy = async () => {
    try {
      const r = await forkWorkspace(id);
      rememberLink({ id: r.id, language: template.name, expiresAt: r.expiresAt, token: r.deleteToken, workspace: true });
      toast('Your copy is ready.');
      navigate({ to: '/s/$id', params: { id: r.id } });
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not make a copy.'); }
  };
  const remove = async () => {
    const ok = await dialog.confirm({
      title: 'Delete this workspace?', message: 'Its files, terminals and link are deleted for good. Download a .zip first if you want to keep them.',
      confirmLabel: 'Delete workspace', danger: true,
    });
    if (!ok) return;
    try { await deleteWorkspace(id); forgetLink(id); navigate({ to: '/editor' }); } catch (e) { toast(e instanceof Error ? e.message : 'Could not delete it.'); }
  };
  // Run: a project with a dev server starts it in the background (its log in the "dev server" tab);
  // a plain program (node index.js, go run .) runs in the terminal.
  const runDev = () => {
    termPanel.current?.expand();
    if (template.port && owner) { if (dev?.state === 'running') terminal.current?.showDev(); else void devDo('start'); return; }
    terminal.current?.run(template.dev);
  };

  const tabs: FileTab[] = useMemo(() => [NO_ENTRY, ...files.map(f => ({ key: f.path, name: f.path, content: '' }))], [files]);

  const editor = (
    <section className="bg-background flex h-full min-h-0 flex-col" aria-label="Code">
      {current ? (
        <>
          <EditorTabs files={tabs} openKeys={files.map(f => f.path)} activeKey={current.path} onSelect={setActive} onClose={closeTab} onNew={() => toast('Use New file in the explorer.')} />
          <Breadcrumbs path={current.path} />
          <div className="min-h-0 flex-1">
            {current.loading ? <p className="text-muted-foreground p-4 text-sm">Loading…</p>
              : current.error ? <p className="text-destructive p-4 text-sm">{current.error}</p>
              : current.binary ? <p className="text-muted-foreground p-4 text-sm">This is a binary file. Download it from the explorer.</p>
              : (
                <CodeEditor
                  fileKey={current.path} value={current.content} mode={modeForFile(current.path, 'plain')}
                  onChange={content => setFiles(fs => fs.map(f => (f.path === current.path ? { ...f, content } : f)))}
                  onRun={runDev} fontSize={prefs.fontSize} wrap={prefs.wrap} onCursor={setCursor}
                />
              )}
          </div>
        </>
      ) : (
        <div className="text-muted-foreground flex h-full items-center justify-center text-sm">Open a file from the explorer.</div>
      )}
    </section>
  );

  const center = (
    <ResizablePanelGroup
      orientation="vertical" id="rv-project-center" groupRef={centerGroup}
      defaultLayout={centerLayout.defaultLayout ?? { editor: 60, terminal: 40 }} onLayoutChanged={centerLayout.onLayoutChanged}
    >
      <ResizablePanel id="editor" minSize={0}>{editor}</ResizablePanel>
      <ResizableHandle className={cn(!termOpen && 'pointer-events-none opacity-0')} />
      <ResizablePanel
        id="terminal" panelRef={termPanel} collapsible collapsedSize={0} minSize={100}
        onResize={s => { setTermOpen(s.inPixels > 0); if (termMax && s.asPercentage < 95) setTermMax(false); }}
      >
        <PtyTerminal
          ref={terminal} workspaceId={id} enabled={owner && status === 'running'} visible={termOpen}
          maximized={termMax} onMaximize={maximizeTerminal} onClose={() => termPanel.current?.collapse()}
          onActivity={() => setTick(t => t + 1)}
          devBar={dev && (
            <div className="bg-layer flex h-9 shrink-0 items-center gap-2 border-b px-3 text-xs" aria-label="Dev server">
              <span className="inline-flex items-center gap-1.5 font-medium" aria-live="polite">
                <span className={cn('lp-dot', dev.state === 'running' ? 'ok' : dev.state === 'exited' && dev.exitCode ? 'bad' : '')} />
                {dev.state === 'running' ? 'Running' : dev.state === 'exited' ? `Exited (code ${dev.exitCode})` : 'Stopped'}
              </span>
              <code className="text-muted-foreground min-w-0 flex-1 truncate font-mono" title={dev.command}>{dev.command || 'No command set'}</code>
              {dev.autostart && <span className="text-helper hidden sm:inline">Starts on open</span>}
              {dev.state === 'running'
                ? <>
                  <Button variant="outline" size="xs" onClick={() => devDo('restart')}><RotateCcw />Restart</Button>
                  <Button variant="outline" size="xs" onClick={() => devDo('stop')}><Square />Stop</Button>
                </>
                : <Button size="xs" disabled={!dev.command} onClick={() => devDo('start')}><Play />Start</Button>}
              <PanelAction label="Dev server settings" onClick={() => setDevOpen(true)}><SettingsIcon /></PanelAction>
            </div>
          )}
        />
      </ResizablePanel>
    </ResizablePanelGroup>
  );

  const preview = (
    <aside className="bg-chrome flex h-full min-h-0 flex-col" aria-label="Preview">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
        <span className="lp-label px-1">Preview</span>
        <select
          aria-label="Port" value={port ?? ''} onChange={e => { setPort(Number(e.target.value) || null); setPreviewKey(k => k + 1); }}
          className="bg-layer h-7 rounded-md border px-1.5 text-xs"
        >
          {!port && <option value="">port</option>}
          {[...new Set([...(port ? [port] : []), ...ports])].sort((a, b) => a - b).map(p => <option key={p} value={p}>:{p}{ports.includes(p) ? '' : ' (not running)'}</option>)}
        </select>
        <input
          aria-label="Path" value={previewPath} onChange={e => setPreviewPath(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') setPreviewKey(k => k + 1); }}
          className="bg-layer h-7 min-w-0 flex-1 rounded-md border px-2 font-mono text-xs" spellCheck={false}
        />
        <PanelAction label="Reload" onClick={() => setPreviewKey(k => k + 1)}><RefreshCw /></PanelAction>
        <PanelAction label="Open in a new tab" disabled={!previewSrc} onClick={() => open_(previewSrc)}><ExternalLink /></PanelAction>
      </div>
      <div className="min-h-0 flex-1 bg-white">
        {status !== 'running' ? (
          <p className="text-muted-foreground bg-chrome h-full p-4 text-sm">The preview shows your dev server once the workspace is running.</p>
        ) : !port ? (
          <div className="bg-chrome text-muted-foreground grid h-full content-center justify-items-center gap-3 p-4 text-center text-sm">
            <p>Start a dev server and it shows up here.</p>
            {owner && template.port && <Button size="sm" onClick={runDev}><Play />Start the dev server</Button>}
            {owner && template.port && <button type="button" className="text-link hover:text-brand-hover text-xs" onClick={() => { void refreshDev(); setDevOpen(true); }}>Start it whenever the workspace opens</button>}
          </div>
        ) : (
          <iframe key={previewKey} title="Preview" src={previewSrc} className="h-full w-full border-0" allow="clipboard-read; clipboard-write; fullscreen" />
        )}
      </div>
    </aside>
  );

  const statusDot = status === 'running' ? 'ok' : status === 'starting' || status === 'queued' ? 'busy' : status === 'busy' ? 'warn' : status === 'stopped' ? '' : 'bad';
  const statusWord = { running: 'Running', starting: 'Starting…', queued: 'Waiting for a slot', stopped: 'Stopped', busy: 'Busy', error: 'Error' }[status];

  return (
    <div className="bg-background flex h-svh flex-col">
      <header className="bg-background flex h-11 shrink-0 items-center gap-1 border-b pr-2 pl-3">
        <a href="/editor" className="hover:bg-layer-hover mr-1 flex h-8 items-center gap-2 rounded-md px-1.5 transition-colors" aria-label="Runverse home">
          <Logo className="size-5" />
          <span className="hidden text-(length:--fs-md) font-semibold sm:inline">runverse</span>
        </a>
        <LanguagePicker
          current={{ id: template.id, name: template.name }} languages={languages}
          onPick={l => navigate({ to: '/editor/$lang', params: { lang: l } })} onNewProject={() => navigate({ to: '/editor', hash: 'projects' })}
        />
        <span className="text-muted-foreground inline-flex items-center gap-1.5 px-2 text-xs" aria-live="polite"><span className={cn('lp-dot', statusDot)} />{statusWord}</span>
        {owner ? (
          <button
            type="button" onClick={() => setExtendOpen(true)} title={`${timeLeft(expiresAt)}. Keep it longer`}
            className="text-helper hover:text-foreground hover:bg-layer-hover hidden h-7 truncate rounded-md px-1.5 text-xs underline-offset-2 hover:underline lg:inline"
          >Link works until {formatDate(expiresAt)}</button>
        ) : <span className="text-helper hidden truncate text-xs lg:inline">Link works until {formatDate(expiresAt)}</span>}
        <span className="flex-1" />
        <AccountBadge className="mr-1" />
        <div className="mr-1 hidden md:flex">
          <LayoutToggles items={[
            { icon: 'left', label: `Explorer (${mod}+B)`, open: filesOpen, onToggle: () => { setDbOpen(false); toggle(filesPanel); } },
            { icon: 'bottom', label: 'Terminal (Ctrl+`)', open: termOpen, onToggle: () => { setDbOpen(false); toggle(termPanel); } },
            { icon: 'right', label: `Preview (${mod}+\\)`, open: sideOpen, onToggle: () => { setDbOpen(false); toggle(sidePanel); } },
          ]} />
          <span className="bg-border mx-1.5 h-5 w-px self-center" />
        </div>
        {owner ? (
          <div className="flex items-center">
            {status === 'running'
              ? <>
                <TitleAction label="Restart the workspace (stops every program)" onClick={restart}><RotateCcw /></TitleAction>
                <TitleAction label="Stop the workspace (files are kept)" onClick={stop}><Square /></TitleAction>
              </>
              : <TitleAction label="Start the workspace" onClick={start}><Power /></TitleAction>}
            <TitleAction label="Copy the link" onClick={copyLink}><Copy /></TitleAction>
            <TitleAction label="Download as .zip" onClick={() => open_(zipUrl(id), true)}><Download /></TitleAction>
            {myLink && <TitleAction label="Recovery key (use this project in another browser)" onClick={() => setKeyOpen(true)}><KeyRound /></TitleAction>}
            <TitleAction label="Delete the workspace" onClick={remove}><Trash2 /></TitleAction>
            {template.port !== undefined || template.dev ? (
              <Button size="sm" className="ml-1.5 h-8 gap-1.5 px-3.5 font-semibold" onClick={runDev} disabled={status !== 'running'} title={template.port ? `Start the dev server (${mod}+Enter)` : `Run ${template.dev} (${mod}+Enter)`}>
                <Play className="fill-current" />Run
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center gap-1">
            <span className="text-muted-foreground hidden text-xs md:inline">Read-only. Make your own copy to edit and run it.</span>
            <TitleAction label="Download as .zip" onClick={() => open_(zipUrl(id), true)}><Download /></TitleAction>
            <Button size="sm" className="ml-1.5 h-8 px-3.5 font-semibold" onClick={makeCopy}>Make a copy</Button>
          </div>
        )}
      </header>

      {status === 'queued' && place && <WaitingBanner place={place} onLeave={leave} />}
      {(status === 'busy' || status === 'error' || (status === 'stopped' && statusText)) && (
        <div className={cn('flex items-center gap-3 border-b px-4 py-2 text-sm', status === 'error' ? 'bg-destructive/10' : 'bg-layer')}>
          <span className="flex-1">{statusText}</span>
          {fuelOut && <a href={ACCOUNT_URL} className="text-primary hover:bg-layer-hover shrink-0 rounded-md px-2 py-1 font-medium">Open your account</a>}
          {owner && <Button size="sm" variant="outline" onClick={start}>{status === 'stopped' ? 'Start' : 'Try again'}</Button>}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <nav className="bg-background flex w-12 shrink-0 flex-col items-stretch border-r" aria-label="Views">
          <ActivityButton label={dbOpen ? 'Code' : `Code: show or hide the explorer (${mod}+B)`} active={!dbOpen} onClick={() => (dbOpen ? setDbOpen(false) : toggle(filesPanel))}><Code2 /></ActivityButton>
          {owner && <ActivityButton label="Databases" active={dbOpen} onClick={() => setDbOpen(true)}><Database /></ActivityButton>}
          <ActivityButton label="Start page: languages and projects" onClick={() => navigate({ to: '/editor' })}><LayoutGrid /></ActivityButton>
          <span className="flex-1" />
          <ActivityButton label={dark ? 'Light theme' : 'Dark theme'} onClick={() => setTheme(dark ? 'light' : 'dark')}>{dark ? <Sun /> : <Moon />}</ActivityButton>
          <ActivityButton label={`Settings (${mod}+,)`} onClick={() => setSettingsOpen(true)}><SettingsIcon /></ActivityButton>
        </nav>
        <div className="relative flex min-w-0 flex-1">
        <ResizablePanelGroup orientation="horizontal" id="rv-project-main" defaultLayout={mainLayout.defaultLayout} onLayoutChanged={mainLayout.onLayoutChanged} className="min-w-0">
          <ResizablePanel id="files" panelRef={filesPanel} collapsible collapsedSize={0} minSize={150} maxSize={520} defaultSize={240} onResize={s => setFilesOpen(s.inPixels > 0)}>
            <ProjectExplorer id={id} title={template.name} owner={owner} activePath={active} onOpen={p => void open(p)} onMoved={onMoved} onDeleted={onDeleted} refreshTick={tick} />
          </ResizablePanel>
          <ResizableHandle className={cn(!filesOpen && 'pointer-events-none opacity-0')} />
          <ResizablePanel id="center" minSize={280}>{center}</ResizablePanel>
          <ResizableHandle className={cn(!sideOpen && 'pointer-events-none opacity-0')} />
          <ResizablePanel id="side" panelRef={sidePanel} collapsible collapsedSize={0} minSize={240} defaultSize={460} onResize={s => setSideOpen(s.inPixels > 0)}>{preview}</ResizablePanel>
        </ResizablePanelGroup>
        {/* The Databases view covers the work area; the editor and terminals stay alive underneath. */}
        {dbOpen && owner && (
          <div className="absolute inset-0 z-10">
            <DatabasePanel
              workspaceId={id} framework={template.id} onClose={() => setDbOpen(false)}
              onRunInTerminal={command => { setDbOpen(false); termPanel.current?.expand(); requestAnimationFrame(() => terminal.current?.type(command)); }}
            />
          </div>
        )}
        </div>
      </div>

      <footer className="bg-layer text-muted-foreground flex h-7 shrink-0 items-center gap-1 border-t px-2 text-xs">
        <StatusButton label="Terminal" onClick={() => toggle(termPanel)} active={termOpen}><PanelBottom /></StatusButton>
        <span className="inline-flex items-center gap-1.5 px-1.5" aria-live="polite">
          {!owner ? 'Read-only' : saving ? <><Loader2 className="size-3 animate-spin" />Saving…</> : dirty.length ? `${dirty.length} unsaved` : 'All changes saved'}
        </span>
        <span className="flex-1" />
        <GitHubLink />
        {current && <span className="px-1.5 tabular-nums">Ln {cursor.line}, Col {cursor.col}</span>}
        <span className="px-1.5">{template.name}</span>
      </footer>
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} onError={m => toast(m)} />}
      {extendOpen && <ExtendDialog id={id} expiresAt={expiresAt} maxDays={info.maxDays} onClose={() => setExtendOpen(false)} onExtended={setExpiresAt} />}
      {keyOpen && myLink && <RecoveryKeyDialog id={id} token={myLink.token} name={template.name} onClose={() => setKeyOpen(false)} />}
      {devOpen && dev && <DevServerDialog id={id} dev={dev} onClose={() => setDevOpen(false)} onSaved={s => setDev(d => (d ? { ...d, ...s } : d))} />}
      {dialog.element}
    </div>
  );
}

function open_(url: string, download = false) {
  const a = document.createElement('a');
  a.href = url;
  if (download) a.download = ''; else { a.target = '_blank'; a.rel = 'noopener'; }
  a.click();
}
