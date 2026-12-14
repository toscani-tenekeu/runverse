// The real project tree, read folder by folder from the workspace on the server. Big generated
// folders (node_modules, vendor, .venv…) are only listed when opened.
import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import {
  ChevronRightIcon, DownloadIcon, FilePlus2Icon, FolderPlusIcon, ListCollapseIcon, LoaderCircleIcon, PencilIcon, RefreshCwIcon,
  Trash2Icon, UploadIcon,
} from 'lucide-solid';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger, MenuItem, MenuSeparator, toast } from '@/components/ui';
import { cx } from '@/lib/utils';
import { createDialog } from '../Dialog';
import { FileIcon, FolderIcon } from '../workbench/FileIcon';
import { TreeAction, TreeRow } from '../workbench/Tree';
import { fsOp, listDir, rawUrl, writeFile, zipUrl, type Entry } from './api';
import './project.css';

export interface ProjectExplorerProps {
  id: string;
  title: string;
  owner: boolean;
  activePath: string | null;
  onOpen: (path: string) => void;
  onMoved: (from: string, to: string) => void;
  onDeleted: (path: string) => void;
  /** Bumped from outside (a command ran in the terminal) to re-read the open folders. */
  refreshTick: number;
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const NAME = /^[^/\\\0]{1,255}$/;
const validName = (path: string) =>
  !path || path.split('/').some(p => !NAME.test(p) || p === '.' || p === '..') ? 'Use a name without "\\", and "/" only between folders.' : null;
const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const indent = (depth: number) => ({ 'padding-left': `${12 + depth * 12}px` });

type Listing = { entries: Entry[]; truncated: boolean } | { error: string } | 'loading';

export function ProjectExplorer(props: ProjectExplorerProps) {
  const dialog = createDialog();
  // Listings by folder path ('' is the root). Reconciled by name, so a refresh keeps rows (and open menus) in place.
  const [dirs, setDirs] = createStore<Record<string, Listing>>({});
  const [expanded, setExpanded] = createSignal(new Set(['']));
  const [uploading, setUploading] = createSignal(false);
  let uploadDir = '';
  let fileInput!: HTMLInputElement;
  let folderInput!: HTMLInputElement;

  const read = async (dir: string, quiet = false) => {
    // Keep showing what was there while it reloads; show "Loading…" only the first time.
    const cur = dirs[dir];
    if (!quiet && !(cur && cur !== 'loading' && 'entries' in cur)) setDirs(dir, 'loading');
    try {
      const listing = await listDir(props.id, dir);
      setDirs(dir, reconcile(listing, { key: 'name' }));
    } catch (e) {
      setDirs(dir, reconcile({ error: errorText(e, 'Could not read this folder.') }));
    }
  };
  const refresh = () => { for (const d of expanded()) void read(d, true); };
  const expand = (...more: string[]) => setExpanded(s => new Set([...s, ...more]));

  onMount(() => void read(''));
  createEffect(on(() => props.refreshTick, tick => { if (tick) refresh(); }, { defer: true }));
  // Commands in the terminal change files: re-read the open folders now and then while the page is in view.
  const poll = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 5000);
  onCleanup(() => clearInterval(poll));

  const toggle = (dir: string) => {
    const next = new Set(expanded());
    if (next.has(dir)) next.delete(dir);
    else {
      next.add(dir);
      const cur = dirs[dir];
      if (!cur || (typeof cur === 'object' && 'error' in cur)) void read(dir);
    }
    setExpanded(next);
  };

  const run = async (what: Promise<unknown>, done?: string) => {
    try { await what; if (done) toast(done); } catch (e) { toast(errorText(e, 'That did not work.')); }
  };

  const newFile = async (dir: string) => {
    const name = await dialog.prompt({ title: dir ? `New file in ${dir}` : 'New file', value: '', hint: 'Use "/" to put it in a folder, like app/Models/Post.php', validate: validName });
    if (!name) return;
    const path = join(dir, name);
    if (name.includes('/')) await run(fsOp(props.id, 'mkdir', parentOf(path)).catch(() => {}));
    await run(writeFile(props.id, path, ''));
    expand(dir, parentOf(path));
    await read(dir, true); await read(parentOf(path), true);
    props.onOpen(path);
  };

  const newFolder = async (dir: string) => {
    const name = await dialog.prompt({ title: dir ? `New folder in ${dir}` : 'New folder', value: '', validate: validName });
    if (!name) return;
    await run(fsOp(props.id, 'mkdir', join(dir, name)));
    expand(dir);
    await read(dir, true);
  };

  const rename = async (path: string) => {
    const to = await dialog.prompt({ title: 'Rename or move', value: path, confirmLabel: 'Rename', validate: p => (p === path ? null : validName(p)) });
    if (!to || to === path) return;
    try {
      await fsOp(props.id, 'move', path, to);
      props.onMoved(path, to);
      await read(parentOf(path), true);
      await read(parentOf(to), true);
    } catch (e) { toast(errorText(e, 'Could not rename that.')); }
  };

  const remove = async (path: string, isDir: boolean) => {
    const ok = await dialog.confirm({
      title: `Delete ${path}?`, message: isDir ? 'The folder and everything in it will be deleted. This cannot be undone.' : 'This cannot be undone.',
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await fsOp(props.id, 'delete', path);
      props.onDeleted(path);
      await read(parentOf(path), true);
    } catch (e) { toast(errorText(e, 'Could not delete that.')); }
  };

  const pickUpload = (dir: string, folder: boolean) => { uploadDir = dir; (folder ? folderInput : fileInput).click(); };
  const upload = async (list: File[]) => {
    if (!list.length) return;
    const dir = uploadDir;
    setUploading(true);
    let done = 0;
    try {
      for (const f of list) {
        await writeFile(props.id, join(dir, f.webkitRelativePath || f.name), f);
        done++;
      }
      toast(`Uploaded ${done} file${done === 1 ? '' : 's'}.`);
    } catch (e) {
      toast(errorText(e, 'Upload failed.'));
    } finally {
      setUploading(false);
      expand(dir);
      refresh();
    }
  };

  const download = (url: string) => { const a = document.createElement('a'); a.href = url; a.download = ''; a.click(); };

  const dirMenu = (dir: string) => (
    <>
      <Show when={props.owner}>
        <MenuItem onSelect={() => newFile(dir)}><FilePlus2Icon />New file…</MenuItem>
        <MenuItem onSelect={() => newFolder(dir)}><FolderPlusIcon />New folder…</MenuItem>
        <MenuItem onSelect={() => pickUpload(dir, false)}><UploadIcon />Upload files…</MenuItem>
        <MenuItem onSelect={() => pickUpload(dir, true)}><UploadIcon />Upload a folder…</MenuItem>
        <MenuSeparator />
      </Show>
      <MenuItem onSelect={() => download(zipUrl(props.id, dir))}><DownloadIcon />Download as .zip</MenuItem>
      <MenuItem onSelect={() => void read(dir)}><RefreshCwIcon />Refresh</MenuItem>
      <Show when={props.owner && dir}>
        <MenuSeparator />
        <MenuItem onSelect={() => rename(dir)}><PencilIcon />Rename or move…</MenuItem>
        <MenuItem danger onSelect={() => remove(dir, true)}><Trash2Icon />Delete</MenuItem>
      </Show>
    </>
  );

  function FolderRow(p: { entry: Entry; path: string; depth: number }) {
    const open = () => expanded().has(p.path);
    return (
      <div role="group">
        <ContextMenu>
          <ContextMenuTrigger as="div">
            <TreeRow
              depth={p.depth} expanded={open()} onClick={() => toggle(p.path)} label={p.entry.name}
              title={p.entry.heavy ? `${p.path} (generated: listed when opened)` : p.path}
              icon={<>
                <ChevronRightIcon class={cx('tree-chevron', open() && 'is-open')} />
                <FolderIcon open={open()} class={p.entry.heavy ? 'is-heavy' : undefined} />
              </>}
              actions={<Show when={props.owner}>
                <TreeAction label="New file" onClick={() => newFile(p.path)}><FilePlus2Icon /></TreeAction>
                <TreeAction label="New folder" onClick={() => newFolder(p.path)}><FolderPlusIcon /></TreeAction>
              </Show>}
            />
          </ContextMenuTrigger>
          <ContextMenuContent class="project-explorer-menu">{dirMenu(p.path)}</ContextMenuContent>
        </ContextMenu>
        <Show when={open()}><Dir dir={p.path} depth={p.depth + 1} /></Show>
      </div>
    );
  }

  function FileRow(p: { entry: Entry; path: string; depth: number }) {
    return (
      <ContextMenu>
        <ContextMenuTrigger as="div" class={p.entry.type === 'link' ? 'is-link-entry' : undefined}>
          <TreeRow
            depth={p.depth} active={p.path === props.activePath} label={p.entry.name} title={p.path}
            onClick={() => { if (p.entry.type === 'file') props.onOpen(p.path); }}
            icon={<><span class="tree-chevron-space" /><FileIcon name={p.entry.name} /></>}
            actions={<Show when={props.owner}>
              <TreeAction label="Rename or move" onClick={() => rename(p.path)}><PencilIcon /></TreeAction>
              <TreeAction label="Delete" onClick={() => remove(p.path, false)}><Trash2Icon /></TreeAction>
            </Show>}
          />
        </ContextMenuTrigger>
        <ContextMenuContent class="project-explorer-menu">
          <MenuItem onSelect={() => props.onOpen(p.path)}>Open</MenuItem>
          <MenuItem onSelect={() => download(rawUrl(props.id, p.path))}><DownloadIcon />Download</MenuItem>
          <MenuItem onSelect={() => void navigator.clipboard?.writeText(p.path).catch(() => {})}>Copy path</MenuItem>
          <Show when={props.owner}>
            <MenuSeparator />
            <MenuItem onSelect={() => rename(p.path)}><PencilIcon />Rename or move…</MenuItem>
            <MenuItem danger onSelect={() => remove(p.path, false)}><Trash2Icon />Delete</MenuItem>
          </Show>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  function Dir(p: { dir: string; depth: number }): JSX.Element {
    const listing = () => dirs[p.dir];
    const note = (text: string, cls = 'tree-note') => <div class={cls} style={indent(p.depth)}>{text}</div>;
    return (
      <Switch>
        <Match when={!listing() || listing() === 'loading'}>
          <div class="tree-note is-loading" style={indent(p.depth)}><LoaderCircleIcon class="spin" />Loading…</div>
        </Match>
        <Match when={(() => { const l = listing(); return typeof l === 'object' && 'error' in l ? l : undefined; })()}>
          {l => note(l().error, 'tree-note is-error truncate')}
        </Match>
        <Match when={(() => { const l = listing(); return typeof l === 'object' && 'entries' in l ? l : undefined; })()}>
          {l => (
            <Show when={l().entries.length || p.depth === 0} fallback={note('empty', 'tree-note is-empty')}>
              <For each={l().entries}>{e => (
                <Show when={e.type === 'dir'} fallback={<FileRow entry={e} path={join(p.dir, e.name)} depth={p.depth} />}>
                  <FolderRow entry={e} path={join(p.dir, e.name)} depth={p.depth} />
                </Show>
              )}</For>
              <Show when={l().truncated}>{note('Too many files to list. Use the terminal.', 'tree-note is-empty')}</Show>
            </Show>
          )}
        </Match>
      </Switch>
    );
  }

  return (
    <nav class="project-explorer" aria-label="Files">
      <div class="project-explorer-top"><span class="lp-label">Explorer</span></div>
      <div class="project-explorer-head">
        <span class="project-explorer-name truncate">{props.title}</span>
        <Show when={uploading()}><LoaderCircleIcon class="spin project-explorer-uploading" aria-label="Uploading" /></Show>
        <Show when={props.owner}>
          <TreeAction label="New file" onClick={() => newFile('')}><FilePlus2Icon /></TreeAction>
          <TreeAction label="New folder" onClick={() => newFolder('')}><FolderPlusIcon /></TreeAction>
        </Show>
        <TreeAction label="Refresh" onClick={refresh}><RefreshCwIcon /></TreeAction>
        <TreeAction label="Collapse folders" onClick={() => setExpanded(new Set(['']))}><ListCollapseIcon /></TreeAction>
      </div>
      <ContextMenu>
        <ContextMenuTrigger as="div" role="tree" aria-label="Project files" class="project-explorer-tree">
          <Dir dir="" depth={0} />
        </ContextMenuTrigger>
        <ContextMenuContent class="project-explorer-menu">{dirMenu('')}</ContextMenuContent>
      </ContextMenu>
      <input ref={fileInput} type="file" multiple hidden onChange={e => { void upload(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }} />
      <input
        ref={folderInput} type="file" hidden {...{ webkitdirectory: '', directory: '' }}
        onChange={e => { void upload(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }}
      />
      {dialog.view}
    </nav>
  );
}
