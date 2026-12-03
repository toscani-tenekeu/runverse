import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Download, FilePlus2, FolderPlus, ListCollapse, Loader2, Pencil, RefreshCw, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { cn } from '@/lib/utils';
import { Action, Row } from '../Explorer';
import { useDialog } from '../Dialog';
import { FileIcon, FolderIcon } from '../workbench/FileIcon';
import { fsOp, listDir, rawUrl, writeFile, zipUrl, type Entry } from './api';

// The real project tree, read folder by folder from the workspace on the server. Big generated
// folders (node_modules, vendor, .venv…) are only listed when opened.
interface Props {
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

type Listing = { entries: Entry[]; truncated: boolean } | 'loading' | { error: string };

export function ProjectExplorer({ id, title, owner, activePath, onOpen, onMoved, onDeleted, refreshTick }: Props) {
  const dialog = useDialog();
  const [dirs, setDirs] = useState<Map<string, Listing>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['']));
  const [uploading, setUploading] = useState(false);
  const uploadDir = useRef('');
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const load = useCallback(async (dir: string, quiet = false) => {
    // Keep showing what was there while it reloads; show "Loading…" only the first time.
    if (!quiet) setDirs(m => { const cur = m.get(dir); return cur && cur !== 'loading' && 'entries' in cur ? m : new Map(m).set(dir, 'loading'); });
    try {
      const listing = await listDir(id, dir);
      setDirs(m => new Map(m).set(dir, listing));
    } catch (e) {
      setDirs(m => new Map(m).set(dir, { error: e instanceof Error ? e.message : 'Could not read this folder.' }));
    }
  }, [id]);

  const refresh = useCallback(() => { for (const d of expandedRef.current) void load(d, true); }, [load]);

  useEffect(() => { void load(''); }, [load]);
  useEffect(() => { if (refreshTick) refresh(); }, [refreshTick, refresh]);
  // Commands in the terminal change files: re-read the open folders now and then while the page is in view.
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 5000);
    return () => clearInterval(t);
  }, [refresh]);

  const toggle = (dir: string) => setExpanded(s => {
    const next = new Set(s);
    if (next.has(dir)) next.delete(dir);
    else { next.add(dir); if (!dirs.has(dir) || 'error' in (dirs.get(dir) as object)) void load(dir); }
    return next;
  });

  const run = async (what: Promise<unknown>, done?: string) => {
    try { await what; if (done) toast(done); } catch (e) { toast(e instanceof Error ? e.message : 'That did not work.'); }
  };

  const newFile = async (dir: string) => {
    const name = await dialog.prompt({ title: dir ? `New file in ${dir}` : 'New file', value: '', hint: 'Use "/" to put it in a folder, like app/Models/Post.php', validate: validName });
    if (!name) return;
    const path = join(dir, name);
    if (name.includes('/')) await run(fsOp(id, 'mkdir', parentOf(path)).catch(() => {}));
    await run(writeFile(id, path, ''));
    setExpanded(s => new Set([...s, dir, parentOf(path)]));
    await load(dir, true); await load(parentOf(path), true);
    onOpen(path);
  };

  const newFolder = async (dir: string) => {
    const name = await dialog.prompt({ title: dir ? `New folder in ${dir}` : 'New folder', value: '', validate: validName });
    if (!name) return;
    await run(fsOp(id, 'mkdir', join(dir, name)));
    setExpanded(s => new Set([...s, dir]));
    await load(dir, true);
  };

  const rename = async (path: string) => {
    const to = await dialog.prompt({ title: 'Rename or move', value: path, confirmLabel: 'Rename', validate: p => (p === path ? null : validName(p)) });
    if (!to || to === path) return;
    try {
      await fsOp(id, 'move', path, to);
      onMoved(path, to);
      await load(parentOf(path), true);
      await load(parentOf(to), true);
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not rename that.'); }
  };

  const remove = async (path: string, isDir: boolean) => {
    const ok = await dialog.confirm({
      title: `Delete ${path}?`, message: isDir ? 'The folder and everything in it will be deleted. This cannot be undone.' : 'This cannot be undone.',
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await fsOp(id, 'delete', path);
      onDeleted(path);
      await load(parentOf(path), true);
    } catch (e) { toast(e instanceof Error ? e.message : 'Could not delete that.'); }
  };

  const pickUpload = (dir: string, folder: boolean) => { uploadDir.current = dir; (folder ? folderInput : fileInput).current?.click(); };
  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    let done = 0;
    try {
      for (const f of Array.from(list)) {
        const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
        await writeFile(id, join(uploadDir.current, rel), f).then(() => { done++; });
      }
      toast(`Uploaded ${done} file${done === 1 ? '' : 's'}.`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      setUploading(false);
      setExpanded(s => new Set([...s, uploadDir.current]));
      refresh();
    }
  };

  const download = (url: string) => { const a = document.createElement('a'); a.href = url; a.download = ''; a.click(); };

  const dirMenu = (dir: string) => (
    <>
      {owner && <>
        <ContextMenuItem onSelect={() => newFile(dir)}><FilePlus2 />New file…</ContextMenuItem>
        <ContextMenuItem onSelect={() => newFolder(dir)}><FolderPlus />New folder…</ContextMenuItem>
        <ContextMenuItem onSelect={() => pickUpload(dir, false)}><Upload />Upload files…</ContextMenuItem>
        <ContextMenuItem onSelect={() => pickUpload(dir, true)}><Upload />Upload a folder…</ContextMenuItem>
        <ContextMenuSeparator />
      </>}
      <ContextMenuItem onSelect={() => download(zipUrl(id, dir))}><Download />Download as .zip</ContextMenuItem>
      <ContextMenuItem onSelect={() => void load(dir)}><RefreshCw />Refresh</ContextMenuItem>
      {owner && dir && <>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => rename(dir)}><Pencil />Rename or move…</ContextMenuItem>
        <ContextMenuItem variant="destructive" onSelect={() => remove(dir, true)}><Trash2 />Delete</ContextMenuItem>
      </>}
    </>
  );

  const renderDir = (dir: string, depth: number): ReactNode => {
    const listing = dirs.get(dir);
    if (!listing || listing === 'loading') {
      return <div className="text-muted-foreground flex h-7 items-center gap-1.5 text-xs" style={{ paddingLeft: 12 + depth * 12 }}><Loader2 className="size-3 animate-spin" />Loading…</div>;
    }
    if ('error' in listing) return <div className="text-destructive h-7 truncate text-xs leading-7" style={{ paddingLeft: 12 + depth * 12 }}>{listing.error}</div>;
    if (!listing.entries.length && depth > 0) return <div className="text-helper h-7 text-xs leading-7 italic" style={{ paddingLeft: 12 + depth * 12 }}>empty</div>;
    return (
      <>
        {listing.entries.map(e => {
          const path = join(dir, e.name);
          if (e.type === 'dir') {
            const open = expanded.has(path);
            return (
              <div key={'d:' + path} role="group">
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div>
                      <Row
                        depth={depth} expanded={open} onClick={() => toggle(path)} label={e.name}
                        title={e.heavy ? `${path} (generated: listed when opened)` : path}
                        icon={<>
                          <ChevronRight className={cn('text-muted-foreground size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
                          <FolderIcon open={open} className={cn(e.heavy && 'opacity-60')} />
                        </>}
                        actions={owner ? <>
                          <Action label="New file" onClick={() => newFile(path)}><FilePlus2 /></Action>
                          <Action label="New folder" onClick={() => newFolder(path)}><FolderPlus /></Action>
                        </> : null}
                      />
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-52">{dirMenu(path)}</ContextMenuContent>
                </ContextMenu>
                {open && renderDir(path, depth + 1)}
              </div>
            );
          }
          return (
            <ContextMenu key={'f:' + path}>
              <ContextMenuTrigger asChild>
                <div className={cn(e.type === 'link' && 'opacity-60')}>
                  <Row
                    depth={depth} active={path === activePath} onClick={() => e.type === 'file' && onOpen(path)} label={e.name} title={path}
                    icon={<><span className="size-3.5 shrink-0" /><FileIcon name={e.name} /></>}
                    actions={owner ? <>
                      <Action label="Rename or move" onClick={() => rename(path)}><Pencil /></Action>
                      <Action label="Delete" onClick={() => remove(path, false)}><Trash2 /></Action>
                    </> : null}
                  />
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-52">
                <ContextMenuItem onSelect={() => onOpen(path)}>Open</ContextMenuItem>
                <ContextMenuItem onSelect={() => download(rawUrl(id, path))}><Download />Download</ContextMenuItem>
                <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(path).catch(() => {})}>Copy path</ContextMenuItem>
                {owner && <>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => rename(path)}><Pencil />Rename or move…</ContextMenuItem>
                  <ContextMenuItem variant="destructive" onSelect={() => remove(path, false)}><Trash2 />Delete</ContextMenuItem>
                </>}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
        {listing.truncated && <div className="text-helper h-7 text-xs leading-7 italic" style={{ paddingLeft: 12 + depth * 12 }}>Too many files to list. Use the terminal.</div>}
      </>
    );
  };

  return (
    <nav className="bg-chrome flex h-full min-h-0 flex-col" aria-label="Files">
      <div className="flex h-9 shrink-0 items-center px-3"><span className="lp-label">Explorer</span></div>
      <div className="group/head flex h-8 shrink-0 items-center gap-0.5 pr-2 pl-3 text-(length:--fs-sm) font-semibold">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {uploading && <Loader2 className="text-muted-foreground size-3.5 animate-spin" aria-label="Uploading" />}
        {owner && <Action label="New file" onClick={() => newFile('')}><FilePlus2 /></Action>}
        {owner && <Action label="New folder" onClick={() => newFolder('')}><FolderPlus /></Action>}
        <Action label="Refresh" onClick={refresh}><RefreshCw /></Action>
        <Action label="Collapse folders" onClick={() => setExpanded(new Set(['']))}><ListCollapse /></Action>
      </div>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div role="tree" aria-label="Project files" className="min-h-0 flex-1 overflow-y-auto pt-0.5 pb-6 text-(length:--fs-sm)">
            {renderDir('', 0)}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52">{dirMenu('')}</ContextMenuContent>
      </ContextMenu>
      <input ref={fileInput} type="file" multiple hidden onChange={e => { void upload(e.target.files); e.target.value = ''; }} />
      <input ref={folderInput} type="file" hidden {...{ webkitdirectory: '', directory: '' }} onChange={e => { void upload(e.target.files); e.target.value = ''; }} />
      {dialog.element}
    </nav>
  );
}
