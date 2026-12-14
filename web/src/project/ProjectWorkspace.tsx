// A project workspace: the real project on the server, a real shell, and the dev server in the preview.
import { createAsync, useNavigate } from '@solidjs/router';
import {
  createEffect, createMemo, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, untrack, type JSX,
} from 'solid-js';
import { createStore, produce } from 'solid-js/store';
import {
  Code2Icon, CopyIcon, DatabaseIcon, DownloadIcon, ExternalLinkIcon, KeyRoundIcon, LayoutGridIcon, LoaderCircleIcon, MoonIcon,
  PanelBottomIcon, PlayIcon, PowerIcon, RefreshCwIcon, RotateCcwIcon, SettingsIcon, SquareIcon, SunIcon, Trash2Icon,
} from 'lucide-solid';
import {
  Button, Panel, PanelGroup, ResizeHandle, toast, type PanelGroupHandle, type PanelHandle,
} from '@/components/ui';
import { formatDate } from '@/lib/format';
import { cx } from '@/lib/utils';
import { languagesQuery } from '../api';
import { AccountBadge } from '../account/AccountBadge';
import { ACCOUNT_URL } from '../account/account';
import { CodeEditor } from '../CodeEditor';
import { DatabasePanel } from '../db/DatabasePanel';
import { createDialog } from '../Dialog';
import { Breadcrumbs, EditorTabs } from '../EditorTabs';
import { recentlyActive } from '../limits/client';
import { WaitingBanner, waitForSlot } from '../limits/WaitingRoom';
import { forgetLink, linkUrl, rememberLink, updateLink, type SharedLink } from '../links';
import { modeForFile } from '../modes';
import { editorPrefs } from '../prefs';
import { SettingsDialog } from '../Settings';
import { load } from '../storage';
import { isDark, setTheme } from '../theme';
import { ActivityButton, GitHubLink, LayoutToggles, Logo, StatusButton, TitleAction } from '../workbench/chrome';
import type { FileTab } from '../workbench/files';
import { mod } from '../workbench/keys';
import { LanguagePicker } from '../workbench/LanguagePicker';
import { PanelAction } from '../workbench/PanelAction';
import {
  ApiError, deleteWorkspace, devAction, forkWorkspace, getDev, getPorts, leaveQueue, previewFor, readFile, workspaceAction,
  writeFile, zipUrl, type DevInfo, type QueuePlace, type WorkspaceInfo,
} from './api';
import { DevServerDialog, ExtendDialog, RecoveryKeyDialog, timeLeft } from './ProjectDialogs';
import { ProjectExplorer } from './ProjectExplorer';
import { PtyTerminal, type PtyTerminalHandle } from './PtyTerminal';
import { workspaceQuery } from './queries';
import './project.css';

interface OpenFile { path: string; content: string; saved: string; binary: boolean; loading: boolean; error?: string }
type Status = 'stopped' | 'starting' | 'queued' | 'running' | 'busy' | 'error';

// EditorTabs marks its first file as the entry file; projects have none, so the list starts with a blank.
const NO_ENTRY: FileTab = { key: '\0', name: '', content: '' };
const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export function ProjectWorkspace(props: { id: string }) {
  // One retry, like a flaky first request deserves; the error stays on this page.
  const result = createAsync<{ info?: WorkspaceInfo; error?: unknown }>(() => {
    const id = props.id;
    return workspaceQuery(id).catch(() => getWorkspaceInfoAgain(id)).then(info => ({ info }), error => ({ error }));
  });
  return (
    <Show when={result()} fallback={<Centered><LoaderCircleIcon class="spin" /> Opening the workspace…</Centered>}>{r => (
      <Show when={r().info} fallback={<Centered>{errorText(r().error, 'Could not open it.')}</Centered>}>
        {/* The first answer is the one the screen starts from; it keeps its own state afterwards. */}
        {info => <Project info={untrack(info)} />}
      </Show>
    )}</Show>
  );
}

const getWorkspaceInfoAgain = (id: string) => new Promise(r => setTimeout(r, 1000)).then(() => workspaceQuery(id));

function Centered(props: { children: JSX.Element }) {
  return <div class="project-centered">{props.children}</div>;
}

function Project(props: { info: WorkspaceInfo }) {
  const navigate = useNavigate();
  const dialog = createDialog();
  // The workspace itself does not change while it is open: these are constants of the screen.
  const info = props.info;
  const id = info.id;
  const owner = info.owner;
  const template = info.template;
  const languages = createAsync(() => languagesQuery().catch(() => []));

  const [status, setStatus] = createSignal<Status>(info.running ? 'running' : 'stopped');
  const [statusText, setStatusText] = createSignal('');
  /** The tank is empty (hosted plans): the banner links to the account page. */
  const [fuelOut, setFuelOut] = createSignal(false);
  const [files, setFiles] = createStore<OpenFile[]>([]);
  const [active, setActive] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [tick, setTick] = createSignal(0);
  const [edits, setEdits] = createSignal(0);
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [dbOpen, setDbOpen] = createSignal(false);
  const [cursor, setCursor] = createSignal({ line: 1, col: 1 });
  const [expiresAt, setExpiresAt] = createSignal(info.expiresAt);
  const [extendOpen, setExtendOpen] = createSignal(false);
  const [devOpen, setDevOpen] = createSignal(false);
  let terminal: PtyTerminalHandle | undefined;

  // The owner's link in this browser: "last opened" for My projects, and the recovery key shown once.
  const myLink = (load<SharedLink[]>('rv-links') ?? []).find(l => l.id === id);
  const [keyOpen, setKeyOpen] = createSignal(!!(owner && myLink && !myLink.keyShown));
  onMount(() => { if (owner) updateLink(id, { openedAt: Date.now(), expiresAt: info.expiresAt }); });

  const current = createMemo(() => files.find(f => f.path === active()) ?? null);
  const dirty = createMemo(() => files.filter(f => f.content !== f.saved));

  // ---- Workspace container ----
  const [place, setPlace] = createSignal<QueuePlace | null>(null);
  let waiting: AbortController | null = null;
  onCleanup(() => waiting?.abort());
  const start = async () => {
    if (!owner) return;
    setStatus('starting');
    try {
      const r = await workspaceAction(id, 'start');
      if (r.queued) {
        // Every slot is taken: wait in line; the server starts the project when its turn comes.
        setPlace({ position: r.position ?? 1, waiting: r.waiting ?? 1, etaSeconds: r.etaSeconds ?? 60 });
        setStatus('queued');
        waiting?.abort();
        const ctl = new AbortController();
        waiting = ctl;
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
      setStatusText(errorText(e, 'The workspace could not start.'));
    }
  };
  onMount(() => { if (owner && !info.running) void start(); });

  // A visible editor counts as activity; the server stops workspaces nobody looks at.
  if (owner) {
    const beat = setInterval(async () => {
      if (document.visibilityState !== 'visible' || status() !== 'running') return;
      // An open tab nobody touches doesn't keep the workspace awake (others may be waiting for a slot).
      const r = await workspaceAction(id, 'heartbeat', recentlyActive()).catch(() => null);
      if (r && !r.running) {
        setStatus('stopped');
        setFuelOut(r.stoppedFor === 'fuel');
        setStatusText(r.stoppedFor === 'fuel' && r.message ? r.message : 'Stopped after a while without activity (sooner when Runverse is busy). Your files are kept.');
      }
    }, 60_000);
    onCleanup(() => clearInterval(beat));
  }

  const leave = async () => {
    waiting?.abort();
    await leaveQueue(id).catch(() => {});
    setPlace(null); setStatus('stopped'); setStatusText('You left the line. Your files are kept.');
  };
  const stop = async () => { await workspaceAction(id, 'stop').catch(() => {}); setStatus('stopped'); setStatusText('Stopped. Your files are kept.'); };
  const restart = async () => {
    setStatus('starting');
    try { await workspaceAction(id, 'restart'); setStatus('running'); } catch (e) { setStatus('error'); setStatusText(errorText(e, 'Restart failed.')); }
  };

  // ---- Panels ----
  let filesPanel: PanelHandle | undefined;
  let sidePanel: PanelHandle | undefined;
  let termPanel: PanelHandle | undefined;
  let centerGroup: PanelGroupHandle | undefined;
  const [filesOpen, setFilesOpen] = createSignal(true);
  const [sideOpen, setSideOpen] = createSignal(true);
  const [termOpen, setTermOpen] = createSignal(true);
  const [termMax, setTermMax] = createSignal(false);
  let beforeMax: Record<string, number> | null = null;
  const toggle = (p: PanelHandle | undefined) => { if (!p) return; if (p.isCollapsed()) p.expand(); else p.collapse(); };
  const maximizeTerminal = () => {
    const g = centerGroup;
    if (!g) return;
    if (termMax() && beforeMax) { g.setLayout(beforeMax); beforeMax = null; setTermMax(false); return; }
    beforeMax = g.getLayout();
    termPanel?.expand();
    g.setLayout({ editor: 0, terminal: 100 });
    setTermMax(true);
  };

  // ---- Dev server (runs in the background under a supervisor; "Start on open" restarts it with the workspace) ----
  const [dev, setDev] = createSignal<DevInfo | null>(null);
  const refreshDev = async () => {
    if (!owner) return null;
    const d = await getDev(id).catch(() => null);
    if (d) setDev(d);
    return d;
  };
  createEffect(() => {
    if (status() !== 'running' || !owner) return;
    let first = true;
    const check = async () => {
      const d = await refreshDev();
      // Started with the workspace: show its log in the "dev server" tab.
      if (first && d && (d.autostart || d.state !== 'stopped')) terminal?.showDev(d.autostart);
      first = false;
    };
    void check();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void refreshDev(); }, 10_000);
    onCleanup(() => clearInterval(t));
  });
  const devDo = async (action: 'start' | 'stop' | 'restart') => {
    if (action !== 'stop') { termPanel?.expand(); terminal?.showDev(); }
    try {
      const r = await devAction(id, action);
      setDev(d => (d ? { ...d, ...r } : d));
    } catch (e) { toast(errorText(e, 'That did not work.')); }
  };

  // ---- Files ----
  const patchFile = (path: string, change: Partial<OpenFile>) =>
    setFiles(f => f.path === path, produce(f => Object.assign(f, change)));

  const open = async (path: string) => {
    setActive(path);
    if (files.some(f => f.path === path)) return;
    setFiles(files.length, { path, content: '', saved: '', binary: false, loading: true });
    try {
      const f = await readFile(id, path);
      patchFile(path, { content: f.content ?? '', saved: f.content ?? '', binary: f.binary, loading: false });
    } catch (e) {
      patchFile(path, { loading: false, error: errorText(e, 'Could not open it.') });
    }
  };
  onMount(() => void open(template.open));

  const save = async (path?: string) => {
    if (!owner) return;
    const targets = files.filter(f => (path ? f.path === path : true) && f.content !== f.saved && !f.binary && !f.error)
      .map(f => ({ path: f.path, content: f.content }));
    if (!targets.length) return;
    setSaving(true);
    try {
      for (const f of targets) {
        await writeFile(id, f.path, f.content);
        patchFile(f.path, { saved: f.content });
      }
    } catch (e) {
      toast(errorText(e, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  // Saved automatically a moment after typing stops (Ctrl+S saves right away).
  createEffect(on(edits, () => {
    if (!owner || !untrack(dirty).length) return;
    const t = setTimeout(() => void save(), 1000);
    onCleanup(() => clearTimeout(t));
  }, { defer: true }));

  // Terminal output (a generator, git checkout, a formatter) may change open files: reload the ones not being edited.
  const reloadClean = async () => {
    const f = current();
    if (!f || f.loading || f.content !== f.saved || f.binary) return;
    const path = f.path;
    const fresh = await readFile(id, path).catch(() => null);
    if (fresh && fresh.content !== null && fresh.content !== f.saved) {
      const content = fresh.content;
      setFiles(x => x.path === path && x.content === x.saved, produce(x => { x.content = content; x.saved = content; }));
    }
  };
  createEffect(on([tick, active], () => void untrack(reloadClean), { defer: true }));

  const closeTab = (path: string) => {
    const f = files.find(x => x.path === path);
    if (f && f.content !== f.saved) void save(path);
    setFiles(list => list.filter(x => x.path !== path));
    if (active() === path) setActive(files.at(-1)?.path ?? null);
  };
  const onMoved = (from: string, to: string) => {
    const move = (p: string) => (p === from || p.startsWith(from + '/') ? to + p.slice(from.length) : p);
    setFiles(produce(list => { for (const f of list) f.path = move(f.path); }));
    setActive(a => (a ? move(a) : a));
  };
  const onDeleted = (path: string) => {
    const gone = (p: string) => p === path || p.startsWith(path + '/');
    setFiles(list => list.filter(f => !gone(f.path)));
    setActive(a => (a && gone(a) ? null : a));
  };

  // ---- Preview ----
  const [port, setPort] = createSignal<number | null>(template.port ?? null);
  const [ports, setPorts] = createSignal<number[]>([]);
  const [previewPath, setPreviewPath] = createSignal('/');
  const [previewKey, setPreviewKey] = createSignal(0);
  const reloadPreview = () => setPreviewKey(k => k + 1);
  createEffect(() => {
    // Stopped: nothing listens any more, so the dev server is "new" again when the workspace comes back
    // (the preview then reloads by itself).
    if (status() !== 'running') { setPorts([]); return; }
    let alive = true;
    const poll = async () => {
      const r = await getPorts(id).catch(() => null);
      if (!alive || !r) return;
      const prev = ports();
      const added = r.ports.filter(p => !prev.includes(p));
      // A dev server just started: show it (and reload, it was showing "nothing is running").
      if (added.length) {
        setPort(cur => (cur && r.ports.includes(cur) ? cur : added[0]));
        reloadPreview();
      }
      setPorts(r.ports);
    };
    void poll();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void poll(); }, 3000);
    onCleanup(() => { alive = false; clearInterval(t); });
  });
  const previewSrc = () => {
    const p = port();
    if (!p) return '';
    const path = previewPath();
    return previewFor(info, p) + (path.startsWith('/') ? path : '/' + path);
  };
  const portChoices = () => [...new Set([...(port() ? [port()!] : []), ...ports()])].sort((a, b) => a - b);
  // A new object per reload: the keyed <Show> below makes a fresh iframe each time.
  const frame = createMemo(() => ({ key: previewKey() }));

  // ---- Keys ----
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === '`') { e.preventDefault(); toggle(termPanel); return; }
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (document.querySelector('[role="dialog"]')) return;
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); void save(); }
    else if (k === 'b') { e.preventDefault(); toggle(filesPanel); }
    else if (k === '\\') { e.preventDefault(); toggle(sidePanel); }
  };
  addEventListener('keydown', onKey, true);
  const warn = (e: BeforeUnloadEvent) => { if (dirty().length) e.preventDefault(); };
  addEventListener('beforeunload', warn);
  onCleanup(() => { removeEventListener('keydown', onKey, true); removeEventListener('beforeunload', warn); });

  // ---- Actions ----
  const copyLink = () => navigator.clipboard?.writeText(linkUrl(id)).then(() => toast('Link copied')).catch(() => {});
  const makeCopy = async () => {
    try {
      const r = await forkWorkspace(id);
      rememberLink({ id: r.id, language: template.name, expiresAt: r.expiresAt, token: r.deleteToken, workspace: true });
      toast('Your copy is ready.');
      navigate(`/s/${r.id}`);
    } catch (e) { toast(errorText(e, 'Could not make a copy.')); }
  };
  const remove = async () => {
    const ok = await dialog.confirm({
      title: 'Delete this workspace?', message: 'Its files, terminals and link are deleted for good. Download a .zip first if you want to keep them.',
      confirmLabel: 'Delete workspace', danger: true,
    });
    if (!ok) return;
    try { await deleteWorkspace(id); forgetLink(id); navigate('/editor'); } catch (e) { toast(errorText(e, 'Could not delete it.')); }
  };
  // Run: a project with a dev server starts it in the background (its log in the "dev server" tab);
  // a plain program (node index.js, go run .) runs in the terminal.
  const runDev = () => {
    termPanel?.expand();
    if (template.port && owner) { if (dev()?.state === 'running') terminal?.showDev(); else void devDo('start'); return; }
    terminal?.run(template.dev);
  };

  const tabs = createMemo<FileTab[]>(() => [NO_ENTRY, ...files.map(f => ({ key: f.path, name: f.path, content: '' }))]);
  const openKeys = createMemo(() => files.map(f => f.path));

  const statusDot = () => {
    const s = status();
    return s === 'running' ? 'ok' : s === 'starting' || s === 'queued' ? 'busy' : s === 'busy' ? 'warn' : s === 'stopped' ? '' : 'bad';
  };
  const STATUS_WORDS: Record<Status, string> = { running: 'Running', starting: 'Starting…', queued: 'Waiting for a slot', stopped: 'Stopped', busy: 'Busy', error: 'Error' };

  const editor = (
    <section class="project-editor" aria-label="Code">
      <Show when={current()} fallback={<div class="project-empty muted">Open a file from the explorer.</div>}>{f => (
        <>
          <EditorTabs
            files={tabs()} openKeys={openKeys()} activeKey={f().path} onSelect={setActive} onClose={closeTab}
            onNew={() => toast('Use New file in the explorer.')}
          />
          <Breadcrumbs path={f().path} />
          <div class="project-editor-body">
            <Switch>
              <Match when={f().loading}><p class="muted project-note">Loading…</p></Match>
              <Match when={f().error}><p class="danger-text project-note">{f().error}</p></Match>
              <Match when={f().binary}><p class="muted project-note">This is a binary file. Download it from the explorer.</p></Match>
              <Match when={true}>
                <CodeEditor
                  fileKey={f().path} value={f().content} mode={modeForFile(f().path, 'plain')}
                  onChange={content => { patchFile(f().path, { content }); setEdits(n => n + 1); }}
                  onRun={runDev} fontSize={editorPrefs().fontSize} wrap={editorPrefs().wrap} onCursor={setCursor}
                />
              </Match>
            </Switch>
          </div>
        </>
      )}</Show>
    </section>
  );

  const devBar = (
    <Show when={dev()}>{d => (
      <div class="dev-bar" aria-label="Dev server">
        <span class="dev-state" aria-live="polite">
          <span class={cx('lp-dot', d().state === 'running' ? 'ok' : d().state === 'exited' && d().exitCode ? 'bad' : '')} />
          {d().state === 'running' ? 'Running' : d().state === 'exited' ? `Exited (code ${d().exitCode})` : 'Stopped'}
        </span>
        <code class="dev-command truncate" title={d().command}>{d().command || 'No command set'}</code>
        <Show when={d().autostart}><span class="helper dev-autostart-hint">Starts on open</span></Show>
        <Show when={d().state === 'running'} fallback={<Button size="xs" disabled={!d().command} onClick={() => devDo('start')}><PlayIcon />Start</Button>}>
          <Button variant="outline" size="xs" onClick={() => devDo('restart')}><RotateCcwIcon />Restart</Button>
          <Button variant="outline" size="xs" onClick={() => devDo('stop')}><SquareIcon />Stop</Button>
        </Show>
        <PanelAction label="Dev server settings" onClick={() => setDevOpen(true)}><SettingsIcon /></PanelAction>
      </div>
    )}</Show>
  );

  const center = (
    <PanelGroup orientation="vertical" storageKey="rv-project-center" defaultLayout={{ editor: 60, terminal: 40 }} ref={g => (centerGroup = g)}>
      <Panel id="editor" minSize={0}>{editor}</Panel>
      <ResizeHandle class={cx(!termOpen() && 'is-hidden')} disabled={!termOpen()} />
      <Panel
        id="terminal" ref={p => (termPanel = p)} collapsible collapsedSize={0} minSize={100}
        onResize={s => { setTermOpen(s.inPixels > 0); if (termMax() && s.asPercentage < 95) setTermMax(false); }}
      >
        <PtyTerminal
          ref={t => (terminal = t)} workspaceId={id} enabled={owner && status() === 'running'} visible={termOpen()}
          maximized={termMax()} onMaximize={maximizeTerminal} onClose={() => termPanel?.collapse()}
          onActivity={() => setTick(t => t + 1)}
          devBar={devBar}
        />
      </Panel>
    </PanelGroup>
  );

  const preview = (
    <aside class="project-preview" aria-label="Preview">
      <div class="preview-bar">
        <span class="lp-label preview-label">Preview</span>
        <select
          aria-label="Port" class="field field-sm preview-port" value={port() ?? ''}
          onChange={e => { setPort(Number(e.currentTarget.value) || null); reloadPreview(); }}
        >
          <Show when={!port()}><option value="">port</option></Show>
          <For each={portChoices()}>{p => <option value={p}>:{p}{ports().includes(p) ? '' : ' (not running)'}</option>}</For>
        </select>
        <input
          aria-label="Path" class="field field-sm mono preview-path" value={previewPath()} spellcheck={false}
          onInput={e => setPreviewPath(e.currentTarget.value)}
          onKeyDown={e => { if (e.key === 'Enter') reloadPreview(); }}
        />
        <PanelAction label="Reload" onClick={reloadPreview}><RefreshCwIcon /></PanelAction>
        <PanelAction label="Open in a new tab" disabled={!previewSrc()} onClick={() => openUrl(previewSrc())}><ExternalLinkIcon /></PanelAction>
      </div>
      <div class="preview-body">
        <Switch>
          <Match when={status() !== 'running'}>
            <p class="muted preview-note">The preview shows your dev server once the workspace is running.</p>
          </Match>
          <Match when={!port()}>
            <div class="preview-empty muted">
              <p>Start a dev server and it shows up here.</p>
              <Show when={owner && template.port}>
                <Button size="sm" onClick={runDev}><PlayIcon />Start the dev server</Button>
                <button type="button" class="preview-link" onClick={() => { void refreshDev(); setDevOpen(true); }}>Start it whenever the workspace opens</button>
              </Show>
            </div>
          </Match>
          <Match when={frame()} keyed>
            {_reload => <iframe title="Preview" src={previewSrc()} class="preview-frame" allow="clipboard-read; clipboard-write; fullscreen" />}
          </Match>
        </Switch>
      </div>
    </aside>
  );

  return (
    <div class="project">
      <header class="project-header">
        <a href="/editor" class="project-home" aria-label="Runverse home">
          <Logo class="project-logo" />
          <span class="project-home-name">runverse</span>
        </a>
        <LanguagePicker
          current={{ id: template.id, name: template.name }} languages={languages() ?? []}
          onPick={l => navigate(`/editor/${l}`)} onNewProject={() => navigate('/editor#projects')}
        />
        <span class="project-status" aria-live="polite"><span class={cx('lp-dot', statusDot())} />{STATUS_WORDS[status()]}</span>
        <Show when={owner} fallback={<span class="project-expiry truncate">Link works until {formatDate(expiresAt())}</span>}>
          <button type="button" class="project-expiry is-button truncate" onClick={() => setExtendOpen(true)} title={`${timeLeft(expiresAt())}. Keep it longer`}>
            Link works until {formatDate(expiresAt())}
          </button>
        </Show>
        <span class="project-spacer" />
        <AccountBadge class="project-account" />
        <div class="project-layout">
          <LayoutToggles items={[
            { icon: 'left', label: `Explorer (${mod}+B)`, open: filesOpen(), onToggle: () => { setDbOpen(false); toggle(filesPanel); } },
            { icon: 'bottom', label: 'Terminal (Ctrl+`)', open: termOpen(), onToggle: () => { setDbOpen(false); toggle(termPanel); } },
            { icon: 'right', label: `Preview (${mod}+\\)`, open: sideOpen(), onToggle: () => { setDbOpen(false); toggle(sidePanel); } },
          ]} />
          <span class="project-divider" />
        </div>
        <Show
          when={owner}
          fallback={
            <div class="project-actions">
              <span class="muted project-readonly">Read-only. Make your own copy to edit and run it.</span>
              <TitleAction label="Download as .zip" onClick={() => openUrl(zipUrl(id), true)}><DownloadIcon /></TitleAction>
              <Button size="sm" class="project-run" onClick={makeCopy}>Make a copy</Button>
            </div>
          }
        >
          <div class="project-actions">
            <Show when={status() === 'running'} fallback={<TitleAction label="Start the workspace" onClick={start}><PowerIcon /></TitleAction>}>
              <TitleAction label="Restart the workspace (stops every program)" onClick={restart}><RotateCcwIcon /></TitleAction>
              <TitleAction label="Stop the workspace (files are kept)" onClick={stop}><SquareIcon /></TitleAction>
            </Show>
            <TitleAction label="Copy the link" onClick={copyLink}><CopyIcon /></TitleAction>
            <TitleAction label="Download as .zip" onClick={() => openUrl(zipUrl(id), true)}><DownloadIcon /></TitleAction>
            <Show when={myLink}>
              <TitleAction label="Recovery key (use this project in another browser)" onClick={() => setKeyOpen(true)}><KeyRoundIcon /></TitleAction>
            </Show>
            <TitleAction label="Delete the workspace" onClick={remove}><Trash2Icon /></TitleAction>
            <Show when={template.port !== undefined || template.dev}>
              <Button
                size="sm" class="project-run" onClick={runDev} disabled={status() !== 'running'}
                title={template.port ? `Start the dev server (${mod}+Enter)` : `Run ${template.dev} (${mod}+Enter)`}
              ><PlayIcon class="is-filled" />Run</Button>
            </Show>
          </div>
        </Show>
      </header>

      <Show when={status() === 'queued' ? place() : null}>{p => <WaitingBanner place={p()} onLeave={leave} />}</Show>
      <Show when={status() === 'busy' || status() === 'error' || (status() === 'stopped' && statusText())}>
        <div class={cx('project-banner', status() === 'error' && 'is-error', fuelOut() && 'is-fuel')} role={fuelOut() ? 'alert' : undefined}>
          <span class="project-banner-text">{statusText()}</span>
          <Show when={fuelOut()}><a href={ACCOUNT_URL} rel="external" class="project-banner-link">Open your account</a></Show>
          <Show when={owner}><Button size="sm" variant="outline" onClick={start}>{status() === 'stopped' ? 'Start' : 'Try again'}</Button></Show>
        </div>
      </Show>

      <div class="project-body">
        <nav class="project-activity" aria-label="Views">
          <ActivityButton
            label={dbOpen() ? 'Code' : `Code: show or hide the explorer (${mod}+B)`} active={!dbOpen()}
            onClick={() => (dbOpen() ? setDbOpen(false) : toggle(filesPanel))}
          ><Code2Icon /></ActivityButton>
          <Show when={owner}><ActivityButton label="Databases" active={dbOpen()} onClick={() => setDbOpen(true)}><DatabaseIcon /></ActivityButton></Show>
          <ActivityButton label="Start page: languages and projects" onClick={() => navigate('/editor')}><LayoutGridIcon /></ActivityButton>
          <span class="project-spacer" />
          <ActivityButton label={isDark() ? 'Light theme' : 'Dark theme'} onClick={() => setTheme(isDark() ? 'light' : 'dark')}>
            <Show when={isDark()} fallback={<MoonIcon />}><SunIcon /></Show>
          </ActivityButton>
          <ActivityButton label={`Settings (${mod}+,)`} onClick={() => setSettingsOpen(true)}><SettingsIcon /></ActivityButton>
        </nav>
        <div class="project-work">
          <PanelGroup orientation="horizontal" storageKey="rv-project-main" class="project-panels">
            <Panel
              id="files" ref={p => (filesPanel = p)} collapsible collapsedSize={0} minSize={150} maxSize={520} defaultSize={240}
              onResize={s => setFilesOpen(s.inPixels > 0)}
            >
              <ProjectExplorer
                id={id} title={template.name} owner={owner} activePath={active()} onOpen={p => void open(p)}
                onMoved={onMoved} onDeleted={onDeleted} refreshTick={tick()}
              />
            </Panel>
            <ResizeHandle class={cx(!filesOpen() && 'is-hidden')} disabled={!filesOpen()} />
            <Panel id="center" minSize={280}>{center}</Panel>
            <ResizeHandle class={cx(!sideOpen() && 'is-hidden')} disabled={!sideOpen()} />
            <Panel
              id="side" ref={p => (sidePanel = p)} collapsible collapsedSize={0} minSize={240} defaultSize={460}
              onResize={s => setSideOpen(s.inPixels > 0)}
            >{preview}</Panel>
          </PanelGroup>
          {/* The Databases view covers the work area; the editor and terminals stay alive underneath. */}
          <Show when={dbOpen() && owner}>
            <div class="project-db">
              <DatabasePanel
                workspaceId={id} framework={template.id} onClose={() => setDbOpen(false)}
                onRunInTerminal={command => { setDbOpen(false); termPanel?.expand(); requestAnimationFrame(() => terminal?.type(command)); }}
              />
            </div>
          </Show>
        </div>
      </div>

      <footer class="project-footer">
        <StatusButton label="Terminal" onClick={() => toggle(termPanel)} active={termOpen()}><PanelBottomIcon /></StatusButton>
        <span class="project-saved" aria-live="polite">
          <Switch fallback="All changes saved">
            <Match when={!owner}>Read-only</Match>
            <Match when={saving()}><LoaderCircleIcon class="spin" />Saving…</Match>
            <Match when={dirty().length}>{dirty().length} unsaved</Match>
          </Switch>
        </span>
        <span class="project-spacer" />
        <GitHubLink />
        <Show when={current()}><span class="project-cursor">Ln {cursor().line}, Col {cursor().col}</span></Show>
        <span class="project-footer-name">{template.name}</span>
      </footer>
      <Show when={settingsOpen()}><SettingsDialog onClose={() => setSettingsOpen(false)} onError={m => toast(m)} /></Show>
      <Show when={extendOpen()}>
        <ExtendDialog id={id} expiresAt={expiresAt()} maxDays={info.maxDays} onClose={() => setExtendOpen(false)} onExtended={setExpiresAt} />
      </Show>
      <Show when={keyOpen() && myLink}>{l => <RecoveryKeyDialog id={id} token={l().token} name={template.name} onClose={() => setKeyOpen(false)} />}</Show>
      <Show when={devOpen() ? dev() : null}>{d => (
        <DevServerDialog id={id} dev={d()} onClose={() => setDevOpen(false)} onSaved={s => setDev(x => (x ? { ...x, ...s } : x))} />
      )}</Show>
      {dialog.view}
    </div>
  );
}

function openUrl(url: string, download = false) {
  const a = document.createElement('a');
  a.href = url;
  if (download) a.download = ''; else { a.target = '_blank'; a.rel = 'noopener'; }
  a.click();
}
