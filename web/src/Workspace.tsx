// The snippet workspace (/editor/:lang and shared snippets): files | editor over terminal | output or preview.
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createStore } from 'solid-js/store';
import { createAsync, useNavigate } from '@solidjs/router';
import {
  ChevronRightIcon, Code2Icon, DatabaseIcon, DownloadIcon, EllipsisIcon, FilesIcon, FocusIcon, FolderGit2Icon,
  FolderInputIcon, LayoutGridIcon, Loader2Icon, MoonIcon, PanelBottomIcon, PanelRightIcon, PlayIcon, RotateCcwIcon,
  SearchIcon, SettingsIcon, Share2Icon, SunIcon, UploadIcon,
} from 'lucide-solid';
import {
  Button, Drawer, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuSub, MenuTrigger, Panel, PanelGroup,
  ResizeHandle, Tooltip, toast, type PanelGroupHandle, type PanelHandle,
} from '@/components/ui';
import { cx } from '@/lib/utils';
import { formatDate } from '@/lib/format';
import { languagesQuery, runCode, shareCode, type Code, type Expiry, type Language, type RunResult } from './api';
import { CodeEditor } from './CodeEditor';
import { CommandPalette, type PaletteCommand } from './CommandPalette';
import { downloadWorkspaceZip } from './export';
import { createDialog } from './Dialog';
import { Explorer } from './Explorer';
import { Breadcrumbs, EditorTabs } from './EditorTabs';
import { Terminal } from './Terminal';
import { editorPrefs } from './prefs';
import { load, save } from './storage';
import { isDark, setTheme } from './theme';
import { ImportDialog, ImportReportDialog, SettingsDialog, ShareDialog, type ImportKind, type ImportReport } from './Settings';
import { MAX_FILES, MAX_FOLDER_BYTES, PATH, formatBytes, readPicked, readWorkspaceZip, setPendingWorkspace } from './import';
import { rememberLink } from './links';
import { AccountBadge } from './account/AccountBadge';
import { WebPreview } from './WebPreview';
import { buildDocument, type LogLine } from './preview';
import { buildFrameworkDocument } from './bundler';
import { modeForFile } from './modes';
import { ServerPreview, type ServerPreviewHandle } from './ServerPreview';
import { LanguagePicker } from './workbench/LanguagePicker';
import { PanelAction } from './workbench/PanelAction';
import { ActivityButton, GitHubLink, LayoutToggles, Logo, StatusButton, TitleAction } from './workbench/chrome';
import { allFolders, draftKey, starter, type FileTab } from './workbench/files';
import { mod } from './workbench/keys';
import { isMobile } from './workbench/mobile';
import './workspace.css';

let nextKey = 0;
const toTabs = (code: Code): FileTab[] => code.files.map(f => ({ key: String(nextKey++), ...f }));

const EXPIRIES: { id: Expiry; label: string }[] = [
  { id: '1h', label: '1 hour' }, { id: '1d', label: '1 day' }, { id: '7d', label: '7 days' },
  { id: '15d', label: '15 days' }, { id: '20d', label: '20 days' }, { id: '30d', label: '30 days' },
];

// Web pages and frameworks mix kinds of files, so their highlighting follows each file's extension.
const modeFor = (lang: Language, file: string) =>
  lang.id === 'web' || lang.group === 'framework' ? modeForFile(file, lang.mode) : lang.mode;

/** What a backend framework's terminal can do, shown when it opens. */
const TERMINAL_HINTS: Record<string, string> = {
  laravel: 'Commands run in this Laravel project, e.g. php artisan route:list',
  django: 'Commands run in this Django project, e.g. python manage.py check',
  flask: 'Commands run with Flask installed, e.g. python -c "import flask; print(flask.__version__)"',
  fastapi: 'Commands run with FastAPI installed, e.g. python -c "import fastapi; print(fastapi.__version__)"',
  express: 'Commands run with Node.js and Express installed, e.g. node -v',
};

// The explorer is shown unless the person chose to hide it (that choice is remembered on its own, so a one-file
// program closing it doesn't hide it for a multi-file project, and vice versa for sizes).
const FILES_OPEN_KEY = 'rv-files-open';

export interface WorkspaceProps {
  lang: Language;
  initial: Code;
  /** Drafts are kept for /editor/<lang>; a shared snippet stays untouched until it is edited. */
  persist: boolean;
  expiresAt?: number;
}

export function Workspace(props: WorkspaceProps) {
  const navigate = useNavigate();
  const dialog = createDialog();
  const languages = createAsync(() => languagesQuery(), { initialValue: [] });
  const lang = () => props.lang;
  // Pages and frontend frameworks run in the browser; backend frameworks answer requests from the sandbox.
  const isWeb = () => lang().id === 'web' || lang().kind === 'browser';
  const isServer = () => lang().kind === 'server';
  const isFramework = () => lang().kind === 'browser';
  const usesPreview = () => isWeb() || isServer();
  let serverPreview: ServerPreviewHandle | undefined;

  const [ws, setWs] = createStore({
    files: toTabs(props.initial),
    folders: props.initial.folders ?? ([] as string[]),
    stdin: props.initial.stdin,
  });
  // A framework project opens on the file people edit first (App.vue, routes/web.php…), not index.html.
  const [active, setActive] = createSignal((ws.files.find(f => f.name === props.lang.file) ?? ws.files[0]).key);
  const [collapsed, setCollapsed] = createSignal(new Set<string>());
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [importOpen, setImportOpen] = createSignal(false);
  const [report, setReport] = createSignal<ImportReport | null>(null);
  const [focus, setFocus] = createSignal(false);
  const [palette, setPalette] = createSignal(false);
  // The Databases view covers the editor area while open; the editor stays mounted underneath.
  const [dbOpen, setDbOpen] = createSignal(false);
  const [cursor, setCursor] = createSignal({ line: 1, col: 1 });
  const [shared, setShared] = createSignal<{ id: string; expiresAt: number } | null>(null);
  let fileInput!: HTMLInputElement;
  let folderInput!: HTMLInputElement;
  let zipInput!: HTMLInputElement;
  const current = createMemo(() => ws.files.find(f => f.key === active()) ?? ws.files[0]);

  // ---- Panels: files | editor over terminal | output. Each can be hidden, resized, and is remembered. ----
  let filesPanel: PanelHandle | undefined;
  let sidePanel: PanelHandle | undefined;
  let termPanel: PanelHandle | undefined;
  let inputPanel: PanelHandle | undefined;
  let centerGroup: PanelGroupHandle | undefined;
  const mainId = () => (isMobile() ? 'rv-main-phone' : 'rv-main');
  const savedCenter = load<Record<string, number>>('rv-layout:rv-center');
  let filesWanted = load<boolean>(FILES_OPEN_KEY) ?? true;
  const [filesOpen, setFilesOpen] = createSignal(filesWanted);
  const [sideOpen, setSideOpen] = createSignal(true);
  const [termOpen, setTermOpen] = createSignal(!!savedCenter && (savedCenter.terminal ?? 0) > 0);
  const [termMax, setTermMax] = createSignal(false);
  const [mobileFiles, setMobileFiles] = createSignal(false);
  const [stdinOpen, setStdinOpen] = createSignal(props.initial.stdin.length > 0);
  let beforeMax: Record<string, number> | null = null;
  let beforeFocus: { files: boolean; side: boolean; term: boolean } | null = null;

  const toggle = (panel: PanelHandle | undefined, open?: boolean) => {
    if (!panel) return;
    const want = open ?? panel.isCollapsed();
    if (want) panel.expand(); else panel.collapse();
  };
  const toggleFiles = () => {
    if (isMobile()) return setMobileFiles(o => !o);
    const open = !!filesPanel?.isCollapsed();
    filesWanted = open;
    save(FILES_OPEN_KEY, open);
    toggle(filesPanel, open);
  };
  const toggleSide = () => toggle(sidePanel);
  const toggleTerminal = () => toggle(termPanel);
  const maximizeTerminal = () => {
    const g = centerGroup;
    if (!g) return;
    if (termMax() && beforeMax) { g.setLayout(beforeMax); beforeMax = null; setTermMax(false); return; }
    beforeMax = g.getLayout();
    termPanel?.expand();
    g.setLayout({ editor: 0, terminal: 100 });
    setTermMax(true);
  };
  const toggleFocus = () => {
    if (!focus()) {
      beforeFocus = { files: filesOpen(), side: sideOpen(), term: termOpen() };
      filesPanel?.collapse(); sidePanel?.collapse(); termPanel?.collapse();
    } else if (beforeFocus) {
      const b = beforeFocus;
      if (b.files) filesPanel?.expand();
      if (b.side) sidePanel?.expand();
      if (b.term) termPanel?.expand();
    }
    setFocus(f => !f);
  };

  // Apply the remembered explorer choice once the main panels exist (saved sizes may come from another project).
  const applyFilesWanted = () => queueMicrotask(() => { if (filesWanted) filesPanel?.expand(); else filesPanel?.collapse(); });

  // Tabs: the files that are open. Whatever becomes the active file gets a tab; deleted files lose theirs.
  const [openKeys, setOpenKeys] = createSignal<string[]>([active()]);
  const tabs = createMemo(() => {
    const alive = openKeys().filter(k => ws.files.some(f => f.key === k));
    return alive.includes(current().key) ? alive : [...alive, current().key];
  });
  const closeTab = (key: string) => {
    const keys = tabs();
    if (keys.length < 2) return;
    const at = keys.indexOf(key);
    const rest = keys.filter(k => k !== key);
    batch(() => {
      if (key === current().key) setActive(rest[Math.max(0, at - 1)]);
      setOpenKeys(rest);
    });
  };
  // Remember the tabs as shown, so a tab that appeared for the active file stays when another file opens.
  createEffect(on(tabs, t => {
    const o = openKeys();
    if (t.length !== o.length || t.some((k, i) => k !== o[i])) setOpenKeys(t);
  }));
  const openFile = (key: string) => { setActive(key); setMobileFiles(false); };

  const code = createMemo<Code>(() => ({
    language: lang().id,
    files: ws.files.map(f => ({ name: f.name, content: f.content })),
    folders: [...ws.folders],
    stdin: ws.stdin,
  }));

  // Drafts live in localStorage (about 5 MB), so big imported workspaces are not kept as drafts.
  createEffect(() => {
    const c = code();
    if (!props.persist) return;
    const size = c.files.reduce((n, f) => n + f.content.length, 0);
    save(draftKey(c.language), size > 1_000_000 ? null : c);
  });

  const flash = (msg: string) => toast(msg);

  // ---- Running ----
  const [running, setRunning] = createSignal(false);
  const [result, setResult] = createSignal<RunResult>();
  const [runError, setRunError] = createSignal<string>();
  const [runTick, setRunTick] = createSignal(0); // changes when a run starts or finishes
  let runId = 0;
  const resetRun = () => { runId++; batch(() => { setRunning(false); setResult(undefined); setRunError(undefined); }); };
  const startRun = async () => {
    const id = ++runId;
    batch(() => { setRunning(true); setRunError(undefined); setResult(undefined); setRunTick(t => t + 1); });
    try {
      const r = await runCode(code());
      if (id === runId) setResult(r);
    } catch (e) {
      if (id === runId) setRunError(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === runId) batch(() => { setRunning(false); setRunTick(t => t + 1); });
    }
  };

  // Web projects run in the browser: rebuild the preview shortly after each edit.
  const [webDoc, setWebDoc] = createSignal(props.lang.id === 'web' ? buildDocument(code().files) : '');
  const [webVersion, setWebVersion] = createSignal(0);
  const [logs, setLogs] = createSignal<LogLine[]>([]);
  // Frameworks are compiled, which is asynchronous; a newer build wins over an older one.
  let buildCount = 0;
  const rebuild = (reload = false) => {
    const id = ++buildCount;
    const files = code().files;
    if (!isFramework()) {
      batch(() => {
        setLogs([]);
        setWebDoc(buildDocument(files));
        if (reload) setWebVersion(v => v + 1);
      });
      return;
    }
    void buildFrameworkDocument(files, lang().id).then(built => {
      if (id !== buildCount) return;
      batch(() => {
        setLogs(built.errors.map(text => ({ level: 'error' as const, text })));
        setWebDoc(built.doc);
        if (reload) setWebVersion(v => v + 1);
      });
    });
  };
  createEffect(on(() => code().files, () => {
    if (!isWeb()) return;
    const t = setTimeout(() => rebuild(), isFramework() ? 700 : 500);
    onCleanup(() => clearTimeout(t));
  }));

  const doRun = () => {
    // The result appears in the output panel, so make sure it is visible.
    sidePanel?.expand();
    if (isWeb()) return rebuild(true);
    if (isServer()) return serverPreview?.reload();
    if (!running()) void startRun();
  };

  // ---- Sharing ----
  const [sharing, setSharing] = createSignal(false);
  const share = async (expiresIn: Expiry) => {
    setSharing(true);
    try {
      const { id, expiresAt: until, deleteToken } = await shareCode({ code: code(), expiresIn });
      rememberLink({ id, language: lang().name, expiresAt: until, token: deleteToken });
      setShared({ id, expiresAt: until });
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e));
    } finally {
      setSharing(false);
    }
  };

  // ---- Files and folders ----
  const existing = (extra: string[] = []) => new Set([...ws.files.map(f => f.name), ...allFolders(ws.files, ws.folders), ...extra]);

  const validPath = (path: string, ignore?: string) => {
    if (!PATH.test(path)) return 'Use letters, numbers, dots, dashes or underscores, and "/" between folders (5 levels max).';
    const taken = existing();
    if (ignore) taken.delete(ignore);
    if (taken.has(path)) return `“${path}” already exists.`;
    for (let p = path; p.includes('/');) {
      p = p.slice(0, p.lastIndexOf('/'));
      if (ws.files.some(f => f.name === p)) return `“${p}” is a file, so it can't hold other files.`;
    }
    return null;
  };

  const extOf = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.')) : '');
  const freeName = (folder: string, stem: string, ext: string) => {
    const taken = existing();
    for (let i = 1; ; i++) {
      const path = (folder ? folder + '/' : '') + (i === 1 ? stem : stem + i) + ext;
      if (!taken.has(path)) return path;
    }
  };

  const newFile = async (folder: string) => {
    if (ws.files.length >= MAX_FILES) return flash(`${MAX_FILES} files at most.`);
    const ext = lang().id === 'web' ? '.js' : extOf(lang().file);
    const name = await dialog.prompt({
      title: folder ? `New file in ${folder}` : 'New file',
      value: freeName(folder, 'file', ext),
      hint: 'Use "/" to put it in a folder, like lib/utils' + ext,
      validate: p => validPath(p),
    });
    if (!name) return;
    const tab = { key: String(nextKey++), name, content: '' };
    batch(() => {
      setWs('files', fs => [...fs, tab]);
      setActive(tab.key);
      setCollapsed(c => new Set([...c].filter(f => !name.startsWith(f + '/'))));
    });
  };

  const newFolder = async (folder: string) => {
    const name = await dialog.prompt({
      title: folder ? `New folder in ${folder}` : 'New folder',
      value: freeName(folder, 'folder', ''),
      validate: p => validPath(p),
    });
    if (name) setWs('folders', fs => [...fs, name]);
  };

  const renameFile = async (tab: FileTab) => {
    const name = await dialog.prompt({
      title: 'Rename or move file',
      value: tab.name,
      hint: 'Change the folder part to move it, like src/' + tab.name.slice(tab.name.lastIndexOf('/') + 1),
      confirmLabel: 'Rename',
      validate: p => (p === tab.name ? null : validPath(p, tab.name)),
    });
    if (name && name !== tab.name) setWs('files', f => f.key === tab.key, 'name', name);
  };

  const renameFolder = async (folder: string) => {
    const name = await dialog.prompt({
      title: 'Rename or move folder',
      value: folder,
      confirmLabel: 'Rename',
      validate: p => (p === folder ? null : p.startsWith(folder + '/') ? "A folder can't go inside itself." : validPath(p, folder)),
    });
    if (!name || name === folder) return;
    const move = (path: string) => (path === folder || path.startsWith(folder + '/') ? name + path.slice(folder.length) : path);
    batch(() => {
      setWs('files', {}, 'name', move);
      setWs('folders', fs => fs.map(move));
      setCollapsed(c => new Set([...c].map(move)));
    });
  };

  const deleteFile = async (tab: FileTab) => {
    const ok = await dialog.confirm({ title: `Delete ${tab.name}?`, message: 'This cannot be undone.', confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    const rest = ws.files.filter(f => f.key !== tab.key);
    batch(() => {
      if (active() === tab.key) setActive(rest[0].key);
      setWs('files', rest);
    });
  };

  const deleteFolder = async (folder: string) => {
    const inside = (p: string) => p === folder || p.startsWith(folder + '/');
    const rest = ws.files.filter(f => !inside(f.name));
    if (!rest.length) return flash('Keep at least one file outside this folder.');
    const count = ws.files.length - rest.length;
    const ok = await dialog.confirm({
      title: `Delete ${folder}?`,
      message: count ? `The ${count} file${count > 1 ? 's' : ''} inside will be deleted too. This cannot be undone.` : 'This folder is empty.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    batch(() => {
      if (!rest.some(f => f.key === active())) setActive(rest[0].key);
      setWs('files', rest);
      setWs('folders', fs => fs.filter(f => !inside(f)));
    });
  };

  const setEntry = (tab: FileTab) => setWs('files', fs => [tab, ...fs.filter(f => f.key !== tab.key)]);

  const toggleFolder = (folder: string) => setCollapsed(c => {
    const next = new Set(c);
    if (!next.delete(folder)) next.add(folder);
    return next;
  });

  const updateContent = (content: string) => {
    const key = current().key;
    setWs('files', f => f.key === key, 'content', content);
  };

  const replaceAll = (imported: Code) => {
    const tabs = toTabs(imported);
    batch(() => {
      setWs({ files: tabs, folders: imported.folders ?? [], stdin: imported.stdin });
      setActive(tabs[0].key);
      setCollapsed(new Set<string>());
      resetRun();
    });
  };

  const reset = async () => {
    const ok = await dialog.confirm({
      title: 'Start over?',
      message: 'Your files will be replaced with the starter example.',
      confirmLabel: 'Start over',
      danger: true,
    });
    if (ok) replaceAll(starter(lang()));
  };

  // ---- Import ----
  const chooseImport = (kind: ImportKind) => {
    setImportOpen(false);
    (kind === 'files' ? fileInput : kind === 'folder' ? folderInput : zipInput).click();
  };

  const addPicked = async (list: FileList | null, kind: 'files' | 'folder') => {
    if (!list?.length) return;
    try {
      const { files: picked, skipped } = await readPicked(list, kind);
      const names = new Set(picked.map(f => f.name));
      const replaced = ws.files.filter(f => names.has(f.name)).length;
      const keep = ws.files.filter(f => !names.has(f.name));
      if (keep.length + picked.length > MAX_FILES) return flash(`A workspace holds ${MAX_FILES} files at most.`);
      const total = [...keep, ...picked].reduce((n, f) => n + f.content.length, 0);
      if (total > MAX_FOLDER_BYTES) return flash(`That would make the workspace bigger than ${formatBytes(MAX_FOLDER_BYTES)}.`);
      if (!picked.length) return setReport({ added: 0, replaced: 0, skipped });
      const added = picked.map(f => ({ key: String(nextKey++), ...f }));
      batch(() => {
        setWs('files', [...keep, ...added]);
        setActive(added[0].key);
      });
      filesPanel?.expand();
      if (skipped.length) setReport({ added: picked.length, replaced, skipped });
      else flash(`Imported ${picked.length} file${picked.length === 1 ? '' : 's'}${replaced ? `, replaced ${replaced}` : ''}.`);
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Could not import that.');
    }
  };

  const importWorkspace = async (list: FileList | null) => {
    const file = list?.[0];
    if (!file) return;
    try {
      const imported = await readWorkspaceZip(file);
      if (!languages().some(l => l.id === imported.language && l.installed)) return flash(`This workspace uses “${imported.language}”, which this server doesn't have.`);
      const ok = await dialog.confirm({
        title: 'Replace your workspace?',
        message: `Your current files will be replaced by the ${imported.files.length} file${imported.files.length === 1 ? '' : 's'} in ${file.name}.`,
        confirmLabel: 'Import',
        danger: true,
      });
      if (!ok) return;
      if (imported.language !== lang().id) {
        // A different language is a different editor page: open it with this workspace.
        setPendingWorkspace(imported);
        navigate(`/editor/${imported.language}`);
        return;
      }
      replaceAll(imported);
      flash('Workspace imported.');
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Could not import that workspace.');
    }
  };

  const exportZip = () => downloadWorkspaceZip(code(), `runverse-${lang().id}`);

  // ---- Keyboard shortcuts ----
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === '`') { e.preventDefault(); toggleTerminal(); return; }
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (document.querySelector('[role="dialog"]')) return; // a dialog has the keyboard
      const act = (fn: () => void) => { e.preventDefault(); fn(); };
      if (e.shiftKey) { if (e.key.toLowerCase() === 'p') act(() => setPalette(true)); return; }
      switch (e.key) {
        case 'p': return act(() => setPalette(true));
        case 'b': return act(toggleFiles);
        case '\\': return act(toggleSide);
        case '.': return act(toggleFocus);
        case ',': return act(() => setSettingsOpen(true));
      }
    };
    addEventListener('keydown', onKey, true);
    onCleanup(() => removeEventListener('keydown', onKey, true));
  });

  const runLabel = () => (running() ? 'Running…' : usesPreview() ? 'Reload' : 'Run');
  const sideLabel = () => (usesPreview() ? 'Preview' : 'Output');

  const commands = (): PaletteCommand[] => [
    { id: 'run', label: usesPreview() ? 'Reload preview' : 'Run', icon: <PlayIcon />, shortcut: `${mod}+Enter`, run: doRun },
    { id: 'new-file', label: 'New file…', icon: <FilesIcon />, run: () => void newFile('') },
    { id: 'new-folder', label: 'New folder…', icon: <FilesIcon />, run: () => void newFolder('') },
    { id: 'files', label: 'Toggle file explorer', icon: <FilesIcon />, shortcut: `${mod}+B`, run: toggleFiles },
    { id: 'side', label: `Toggle ${sideLabel().toLowerCase()} panel`, icon: <PanelRightIcon />, shortcut: `${mod}+\\`, run: toggleSide },
    { id: 'databases', label: 'Databases', icon: <DatabaseIcon />, run: () => setDbOpen(o => !o) },
    { id: 'terminal', label: 'Toggle terminal', icon: <PanelBottomIcon />, shortcut: 'Ctrl+`', run: toggleTerminal },
    { id: 'focus', label: focus() ? 'Leave focus mode' : 'Focus mode', icon: <FocusIcon />, shortcut: `${mod}+.`, run: toggleFocus },
    { id: 'theme', label: isDark() ? 'Light theme' : 'Dark theme', icon: isDark() ? <SunIcon /> : <MoonIcon />, run: () => setTheme(isDark() ? 'light' : 'dark') },
    { id: 'import', label: 'Import files, a folder or a workspace…', icon: <DownloadIcon />, run: () => setImportOpen(true) },
    { id: 'export', label: 'Export workspace as .zip', icon: <UploadIcon />, run: exportZip },
    ...EXPIRIES.map(x => ({ id: `share-${x.id}`, label: `Share a link for ${x.label}`, icon: <Share2Icon />, run: () => void share(x.id) })),
    { id: 'reset', label: 'Start over from the example', icon: <RotateCcwIcon />, run: () => void reset() },
    { id: 'settings', label: 'Settings', icon: <SettingsIcon />, shortcut: `${mod}+,`, run: () => setSettingsOpen(true) },
    { id: 'my-projects', label: 'My projects', icon: <FolderGit2Icon />, run: () => navigate('/editor#projects') },
    { id: 'import-project', label: 'Import a project (link and recovery key)…', icon: <FolderInputIcon />, run: () => navigate('/editor#import') },
  ];

  // Rendered in the files panel on a computer and in a drawer on a phone (never both at once).
  const explorer = () => (
    <Explorer
      title={lang().name} files={ws.files} folders={ws.folders} activeKey={current().key} collapsed={collapsed()}
      onOpen={openFile} onToggle={toggleFolder}
      onCollapseAll={() => setCollapsed(new Set(allFolders(ws.files, ws.folders)))}
      onNewFile={f => void newFile(f)} onNewFolder={f => void newFolder(f)}
      onRenameFile={f => void renameFile(f)} onRenameFolder={f => void renameFolder(f)}
      onDeleteFile={f => void deleteFile(f)} onDeleteFolder={f => void deleteFolder(f)}
      onSetEntry={setEntry}
    />
  );

  const center = () => (
    <PanelGroup orientation="vertical" storageKey="rv-center" defaultLayout={{ editor: 100, terminal: 0 }} ref={centerGroup}>
      <Panel id="editor" minSize={0}>
        <section class="ws-editor" aria-label="Code">
          <EditorTabs
            files={ws.files} openKeys={tabs()} activeKey={current().key}
            onSelect={setActive} onClose={closeTab} onNew={() => void newFile('')}
          />
          <Breadcrumbs path={current().name} />
          <div class="ws-editor-code">
            <CodeEditor
              fileKey={current().key} value={current().content} mode={modeFor(lang(), current().name)}
              onChange={updateContent} onRun={doRun}
              fontSize={editorPrefs().fontSize} wrap={editorPrefs().wrap} onCursor={setCursor}
            />
          </div>
        </section>
      </Panel>
      <ResizeHandle class={cx(!termOpen() && 'is-hidden')} />
      <Panel
        id="terminal" ref={termPanel} collapsible collapsedSize={0} minSize={100}
        onResize={s => { setTermOpen(s.inPixels > 0); if (termMax() && s.asPercentage < 95) setTermMax(false); }}
      >
        <Terminal
          visible={termOpen()} maximized={termMax()} onMaximize={maximizeTerminal} onClose={() => termPanel?.collapse()}
          files={code().files} folders={ws.folders}
          available={isServer() ? lang().installed : languages().some(l => l.id === 'bash' && l.installed)}
          framework={isServer() ? { id: lang().id, hint: TERMINAL_HINTS[lang().id] ?? '' } : undefined}
          runTick={runTick()}
        />
      </Panel>
    </PanelGroup>
  );

  // ---- Output side: preview + console, or input + output. ----
  const SectionHead = (head: { label: string; extra?: JSX.Element; onToggle?: () => void; open?: boolean }) => (
    <div class="ws-section-head">
      <Show when={head.onToggle} fallback={<span class="lp-label">{head.label}</span>}>
        <button type="button" class="lp-label ws-section-toggle" aria-expanded={head.open} onClick={() => head.onToggle?.()}>
          <ChevronRightIcon class={cx('ws-chevron', head.open && 'is-open')} />{head.label}
        </button>
      </Show>
      <span class="ws-grow" />
      {head.extra}
    </div>
  );

  const addLog = (keep: number) => (line: LogLine) => setLogs(l => [...l.slice(-keep), line]);

  const previewSide = () => (
    <PanelGroup orientation="vertical">
      <Panel id="preview" minSize={80}>
        <div class="ws-column">
          <SectionHead
            label="Preview"
            extra={isServer()
              ? <span class="helper truncate ws-note">runs your app for each page</span>
              : <PanelAction label={`Reload (${mod}+Enter)`} onClick={doRun}><RotateCcwIcon /></PanelAction>}
          />
          <div class="ws-preview">
            <Show
              when={isServer()}
              fallback={<WebPreview doc={webDoc()} version={webVersion()} onLog={addLog(199)} />}
            >
              <ServerPreview ref={serverPreview} code={code()} onLog={addLog(299)} />
            </Show>
          </div>
        </div>
      </Panel>
      <ResizeHandle />
      <Panel id="console" defaultSize={150} minSize={28} collapsible collapsedSize={28}>
        <div class="ws-column">
          <SectionHead
            label="Console"
            extra={<Show when={logs().length > 0}><button type="button" class="ws-clear" onClick={() => setLogs([])}>Clear</button></Show>}
          />
          <pre class="ws-console">
            <Show
              when={logs().length}
              fallback={<span class="muted">{isServer() ? 'Requests, and what your app prints, show up here.' : 'console.log() output shows up here.'}</span>}
            >
              <For each={logs()}>{l => <span class={`ws-log is-${l.level}`}>{l.text}{'\n'}</span>}</For>
            </Show>
          </pre>
        </div>
      </Panel>
    </PanelGroup>
  );

  const ioSide = () => (
    <PanelGroup orientation="vertical">
      <Panel
        id="stdin" ref={inputPanel} minSize={80} collapsible collapsedSize={28}
        defaultSize={stdinOpen() ? 140 : 28} onResize={s => setStdinOpen(s.inPixels > 30)}
      >
        <div class="ws-column">
          <SectionHead
            label="Input" onToggle={() => toggle(inputPanel)} open={stdinOpen()}
            extra={<span class="helper ws-note">{!stdinOpen() && ws.stdin ? 'has text' : 'stdin'}</span>}
          />
          <Show when={stdinOpen()}>
            <textarea
              class="ws-stdin" value={ws.stdin} onInput={e => setWs('stdin', e.currentTarget.value)} spellcheck={false}
              placeholder="Text your program reads from standard input"
            />
          </Show>
        </div>
      </Panel>
      <ResizeHandle />
      <Panel id="output" minSize={80}>
        <div class="ws-column" aria-live="polite">
          <SectionHead
            label="Output"
            extra={<Show when={!running() && result()}>{r => <span class="helper ws-note ws-tabular">{r().durationMs} ms</span>}</Show>}
          />
          <Output pending={running()} error={runError()} result={result()} />
        </div>
      </Panel>
    </PanelGroup>
  );

  const side = () => (
    <aside class="ws-side" aria-label={usesPreview() ? 'Preview and console' : 'Input and output'}>
      <Show when={usesPreview()} fallback={ioSide()}>{previewSide()}</Show>
    </aside>
  );

  const layoutItems = () => [
    { icon: 'left' as const, label: `Explorer (${mod}+B)`, open: filesOpen(), onToggle: () => { setDbOpen(false); toggleFiles(); } },
    { icon: 'bottom' as const, label: 'Terminal (Ctrl+`)', open: termOpen(), onToggle: () => { setDbOpen(false); toggleTerminal(); } },
    { icon: 'right' as const, label: `${sideLabel()} (${mod}+\\)`, open: sideOpen(), onToggle: () => { setDbOpen(false); toggleSide(); } },
  ];

  return (
    <div class="ws">
      <Show when={!focus()}>
        <header class="ws-header">
          <a href="/" class="ws-home" aria-label="Runverse home">
            <Logo class="ws-logo" />
            <span class="ws-home-name">runverse</span>
          </a>
          <LanguagePicker current={lang()} languages={languages()} onPick={id => navigate(`/editor/${id}`)} />
          <Show when={props.expiresAt}>{at => <span class="ws-expiry helper truncate">Shared link, works until {formatDate(at())}</span>}</Show>

          {/* The command centre, like VS Code: one click to find a file or a command. */}
          <button type="button" class="ws-search" onClick={() => setPalette(true)}>
            <SearchIcon />
            <span class="truncate">Search files and commands</span>
            <kbd class="kbd ws-search-kbd">{mod} P</kbd>
          </button>
          <span class="ws-header-gap" />
          <AccountBadge class="ws-account" />

          <div class="ws-header-actions">
            <TitleAction label="Start over from the example" onClick={() => void reset()}><RotateCcwIcon /></TitleAction>
            <TitleAction label="Import" onClick={() => setImportOpen(true)}><DownloadIcon /></TitleAction>
            <TitleAction label="Export workspace as .zip" onClick={exportZip}><UploadIcon /></TitleAction>
            <ShareMenu pending={sharing()} onShare={id => void share(id)} />
            <span class="ws-divider" />
            <LayoutToggles items={layoutItems()} />
          </div>
          <Menu placement="bottom-end">
            <MenuTrigger class="title-action ws-more" aria-label="More"><EllipsisIcon /></MenuTrigger>
            <MenuContent class="ws-more-menu">
              <MenuItem onSelect={() => setImportOpen(true)}><DownloadIcon />Import…</MenuItem>
              <MenuItem onSelect={exportZip}><UploadIcon />Export as .zip</MenuItem>
              <MenuSub label={<><Share2Icon />Share a link</>}>
                <For each={EXPIRIES}>{x => <MenuItem onSelect={() => void share(x.id)}>{x.label}</MenuItem>}</For>
              </MenuSub>
              <MenuItem onSelect={() => void reset()}><RotateCcwIcon />Start over</MenuItem>
              <MenuSeparator />
              <MenuItem onSelect={() => setSettingsOpen(true)}><SettingsIcon />Settings</MenuItem>
            </MenuContent>
          </Menu>
          <Button size="sm" class="ws-run" onClick={doRun} disabled={running()} title={`${runLabel()} (${mod}+Enter)`}>
            <Show when={!running()} fallback={<Loader2Icon class="spin" />}>
              <Show when={usesPreview()} fallback={<PlayIcon class="ws-run-play" />}><RotateCcwIcon /></Show>
            </Show>
            {runLabel()}
          </Button>
        </header>
      </Show>

      <div class="ws-body">
        <Show when={!focus() && !isMobile()}>
          <nav class="ws-activity" aria-label="Views">
            <ActivityButton
              label={dbOpen() ? 'Code' : `Code: show or hide the explorer (${mod}+B)`} active={!dbOpen()}
              onClick={() => (dbOpen() ? setDbOpen(false) : toggleFiles())}
            ><Code2Icon /></ActivityButton>
            <ActivityButton label={`Go to file (${mod}+P)`} onClick={() => { setDbOpen(false); setPalette(true); }}><SearchIcon /></ActivityButton>
            <ActivityButton label="Databases" active={dbOpen()} onClick={() => setDbOpen(true)}><DatabaseIcon /></ActivityButton>
            <ActivityButton label="Start page: languages and projects" onClick={() => navigate('/editor')}><LayoutGridIcon /></ActivityButton>
            <span class="ws-grow" />
            <ActivityButton label={isDark() ? 'Light theme' : 'Dark theme'} onClick={() => setTheme(isDark() ? 'light' : 'dark')}>
              <Show when={isDark()} fallback={<MoonIcon />}><SunIcon /></Show>
            </ActivityButton>
            <ActivityButton label={`Settings (${mod}+,)`} onClick={() => setSettingsOpen(true)}><SettingsIcon /></ActivityButton>
          </nav>
        </Show>

        <div class="ws-main">
          {/* Desktop and phone layouts are different panel groups, each remembered on its own. */}
          <Show when={mainId()} keyed>{id => (
            <PanelGroup
              orientation={id === 'rv-main-phone' ? 'vertical' : 'horizontal'} storageKey={id}
              onLayoutChange={once(applyFilesWanted)}
            >
              <Show when={id !== 'rv-main-phone'}>
                <Panel
                  id="files" ref={filesPanel} collapsible collapsedSize={0} minSize={150} maxSize={520} defaultSize={filesOpen() ? 230 : 0}
                  onResize={s => setFilesOpen(s.inPixels > 0)}
                >{explorer()}</Panel>
                <ResizeHandle class={cx(!filesOpen() && 'is-hidden')} />
              </Show>
              <Panel id="center" minSize={id === 'rv-main-phone' ? 160 : 280}>{center()}</Panel>
              <ResizeHandle class={cx(!sideOpen() && 'is-hidden')} />
              <Panel
                id="side" ref={sidePanel} collapsible collapsedSize={0}
                minSize={id === 'rv-main-phone' ? 120 : 240} defaultSize={id === 'rv-main-phone' ? '40%' : 420}
                onResize={s => setSideOpen(s.inPixels > 0)}
              >{side()}</Panel>
            </PanelGroup>
          )}</Show>
          <Show when={dbOpen()}>
            {/* Databases run next to a project's workspace; a snippet has none. */}
            <div class="ws-db">
              <p class="ws-db-title">Databases come with projects</p>
              <p class="muted ws-db-text">Create a project (Laravel, Django, Express…) from the start page: it gets its own MariaDB, PostgreSQL, MongoDB, Redis or SQLite, a terminal and a live preview.</p>
              <div class="ws-db-actions">
                <Button size="sm" onClick={() => navigate('/editor')}>Create a project</Button>
                <Button size="sm" variant="outline" onClick={() => setDbOpen(false)}>Close</Button>
              </div>
            </div>
          </Show>
        </div>
      </div>

      <footer class="ws-status">
        <Show when={isMobile() || focus()}>
          <StatusButton label="Files" onClick={toggleFiles} active={isMobile() ? mobileFiles() : filesOpen()}><FilesIcon /></StatusButton>
          <StatusButton label={sideLabel()} onClick={toggleSide} active={sideOpen()}><PanelRightIcon /></StatusButton>
          <StatusButton label="Terminal" onClick={toggleTerminal} active={termOpen()}><PanelBottomIcon /></StatusButton>
        </Show>
        <Show when={focus()}>
          <StatusButton label={runLabel()} onClick={doRun} disabled={running()}><PlayIcon /></StatusButton>
        </Show>
        <RunStatus pending={running()} error={!!runError()} result={result()} preview={usesPreview()} />
        <span class="ws-grow" />
        <GitHubLink />
        <span class="ws-status-item ws-tabular" aria-label="Cursor position">Ln {cursor().line}, Col {cursor().col}</span>
        <span class="ws-status-item ws-status-wide">{ws.files.length} file{ws.files.length === 1 ? '' : 's'}</span>
        <span class="ws-status-item">{lang().name}{lang().version ? ` ${lang().version}` : ''}</span>
        <StatusButton label={focus() ? 'Leave focus mode' : 'Focus mode'} onClick={toggleFocus} active={focus()}><FocusIcon /></StatusButton>
      </footer>

      <Show when={isMobile()}>
        <Drawer open={mobileFiles()} onOpenChange={setMobileFiles} side="left" title="Files" autoFocus={false} class="ws-drawer">
          {explorer()}
        </Drawer>
      </Show>

      <input ref={fileInput} type="file" multiple hidden onChange={e => { void addPicked(e.currentTarget.files, 'files'); e.currentTarget.value = ''; }} />
      <input
        ref={el => { folderInput = el; el.setAttribute('webkitdirectory', ''); el.setAttribute('directory', ''); }}
        type="file" hidden onChange={e => { void addPicked(e.currentTarget.files, 'folder'); e.currentTarget.value = ''; }}
      />
      <input ref={zipInput} type="file" accept=".zip,application/zip" hidden onChange={e => { void importWorkspace(e.currentTarget.files); e.currentTarget.value = ''; }} />
      <Show when={palette()}>
        <CommandPalette files={ws.files} activeKey={current().key} commands={commands()} onPick={openFile} onClose={() => setPalette(false)} />
      </Show>
      <Show when={importOpen()}><ImportDialog onChoose={chooseImport} onClose={() => setImportOpen(false)} /></Show>
      <Show when={report()}>{r => <ImportReportDialog report={r()} onClose={() => setReport(null)} />}</Show>
      <Show when={settingsOpen()}><SettingsDialog onClose={() => setSettingsOpen(false)} onError={flash} /></Show>
      <Show when={shared()}>{s => <ShareDialog id={s().id} expiresAt={s().expiresAt} onClose={() => setShared(null)} />}</Show>
      {dialog.view}
    </div>
  );
}

/** Calls `fn` the first time only. */
const once = (fn: () => void) => {
  let done = false;
  return () => { if (!done) { done = true; fn(); } };
};

function ShareMenu(props: { pending: boolean; onShare: (id: Expiry) => void }) {
  return (
    <Menu placement="bottom-end">
      <Tooltip content="Share a link" side="bottom">
        <MenuTrigger class="title-action" aria-label="Share" disabled={props.pending}>
          <Show when={props.pending} fallback={<Share2Icon />}><Loader2Icon class="spin" /></Show>
        </MenuTrigger>
      </Tooltip>
      <MenuContent class="ws-share-menu">
        <MenuLabel>Link stays available for</MenuLabel>
        <For each={EXPIRIES}>{x => <MenuItem onSelect={() => props.onShare(x.id)}>{x.label}</MenuItem>}</For>
      </MenuContent>
    </Menu>
  );
}

/** The last run, in the status bar: a dot, then a word. */
function RunStatus(props: { pending: boolean; error: boolean; result?: RunResult; preview: boolean }) {
  const state = createMemo(() => {
    const result = props.result;
    if (props.pending) return { tone: 'busy', word: 'Running' };
    if (props.error) return { tone: 'bad', word: 'Could not run' };
    if (!result) return { tone: '', word: 'Ready' };
    const stage = result.compile && result.compile.code !== 0 ? result.compile : result.run;
    const ok = stage === result.run && !stage.signal && stage.code === 0;
    return { tone: ok ? 'ok' : 'bad', word: ok ? `Done in ${result.durationMs} ms` : stage === result.run ? 'Failed' : 'Compile error' };
  });
  return (
    <Show when={!props.preview}>
      <span class="ws-status-item ws-run-status" aria-live="polite"><span class={cx('lp-dot', state().tone)} />{state().word}</span>
    </Show>
  );
}

function Output(props: { pending: boolean; error?: string; result?: RunResult }) {
  const view = createMemo(() => {
    const r = props.result;
    if (!r) return null;
    const compileFailed = !!r.compile && r.compile.code !== 0;
    const stage = compileFailed ? r.compile! : r.run;
    const killed = stage.signal === 'SIGKILL' || stage.code === 137; // 137: killed by the memory limit
    const status = compileFailed ? 'Compilation failed'
      : killed ? 'Stopped: time or memory limit reached'
      : stage.signal ? `Stopped by ${stage.signal}`
      : `Exited with code ${stage.code}`;
    const ok = !compileFailed && !stage.signal && stage.code === 0;
    return { compile: r.compile, compileFailed, stage, status, ok };
  });
  return (
    <Show
      when={!props.pending && !props.error && view()}
      fallback={
        <pre class={cx('ws-output', props.error && !props.pending ? 'danger-text' : 'muted')}>
          {props.pending ? 'Running…' : props.error ?? `Press Run or ${mod}+Enter to see the output here.`}
        </pre>
      }
    >{v => (
      <>
        <pre class="ws-output">
          <Show when={!v().compileFailed && v().compile?.stderr}><span class="ws-log is-warn">{v().compile!.stderr}</span></Show>
          {v().stage.stdout}
          <Show when={v().stage.stderr}><span class="ws-log is-error">{v().stage.stderr}</span></Show>
          <Show when={!v().stage.stdout && !v().stage.stderr}><span class="muted">(no output)</span></Show>
        </pre>
        <p class="ws-output-status"><span class={cx('lp-dot', v().ok ? 'ok' : 'bad')} />{v().status}</p>
      </>
    )}</Show>
  );
}
