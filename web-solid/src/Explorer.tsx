// The snippet workspace's file tree. Shared tree pieces live in workbench/Tree.tsx and workbench/files.ts.
import { createMemo, For, Show } from 'solid-js';
import { ChevronRightIcon, FilePlus2Icon, FolderPlusIcon, ListCollapseIcon, PencilIcon, PlayIcon, Trash2Icon } from 'lucide-solid';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger, MenuItem, MenuSeparator } from '@/components/ui';
import { cx } from '@/lib/utils';
import { allFolders, base, parent, type FileTab } from './workbench/files';
import { FileIcon, FolderIcon } from './workbench/FileIcon';
import { TreeAction, TreeRow } from './workbench/Tree';
import './workspace.css';

export interface ExplorerProps {
  title: string; // the workspace, shown like VS Code's folder name
  files: FileTab[];
  folders: string[];
  activeKey: string;
  collapsed: Set<string>;
  onOpen: (key: string) => void;
  onToggle: (folder: string) => void;
  onCollapseAll: () => void;
  onNewFile: (folder: string) => void;
  onNewFolder: (folder: string) => void;
  onRenameFile: (file: FileTab) => void;
  onRenameFolder: (folder: string) => void;
  onDeleteFile: (file: FileTab) => void;
  onDeleteFolder: (folder: string) => void;
  onSetEntry: (file: FileTab) => void;
}

export function Explorer(props: ExplorerProps) {
  const folders = createMemo(() => allFolders(props.files, props.folders));
  const entry = () => props.files[0];

  // One level of the tree: its folders first, then its files, sorted by path.
  const Level = (level: { dir: string; depth: number }) => {
    const subfolders = createMemo(() => folders().filter(f => parent(f) === level.dir));
    const files = createMemo(() =>
      props.files.filter(f => parent(f.name) === level.dir).sort((a, b) => a.name.localeCompare(b.name)));
    return (
      <>
        <For each={subfolders()}>{f => {
          const open = () => !props.collapsed.has(f);
          return (
            <div role="group">
              <ContextMenu>
                <ContextMenuTrigger>
                  <TreeRow
                    depth={level.depth} expanded={open()} onClick={() => props.onToggle(f)} label={base(f)} title={f}
                    icon={<>
                      <ChevronRightIcon class={cx('tree-chevron', open() && 'is-open')} />
                      <FolderIcon open={open()} name={base(f)} />
                    </>}
                    actions={<>
                      <TreeAction label="New file" onClick={() => props.onNewFile(f)}><FilePlus2Icon /></TreeAction>
                      <TreeAction label="New folder" onClick={() => props.onNewFolder(f)}><FolderPlusIcon /></TreeAction>
                    </>}
                  />
                </ContextMenuTrigger>
                <ContextMenuContent class="explorer-menu">
                  <MenuItem onSelect={() => props.onNewFile(f)}><FilePlus2Icon />New file…</MenuItem>
                  <MenuItem onSelect={() => props.onNewFolder(f)}><FolderPlusIcon />New folder…</MenuItem>
                  <MenuSeparator />
                  <MenuItem onSelect={() => props.onRenameFolder(f)}><PencilIcon />Rename or move…</MenuItem>
                  <MenuItem danger onSelect={() => props.onDeleteFolder(f)}><Trash2Icon />Delete</MenuItem>
                </ContextMenuContent>
              </ContextMenu>
              <Show when={open()}><Level dir={f} depth={level.depth + 1} /></Show>
            </div>
          );
        }}</For>
        <For each={files()}>{f => {
          const isEntry = () => f === entry();
          return (
            <ContextMenu>
              <ContextMenuTrigger>
                <TreeRow
                  depth={level.depth} active={f.key === props.activeKey} onClick={() => props.onOpen(f.key)} label={base(f.name)}
                  title={isEntry() ? `${f.name} (entry file: runs first)` : f.name}
                  icon={<>
                    <span class="tree-spacer" />
                    <span class="entry-icon">
                      <FileIcon name={f.name} />
                      <Show when={isEntry()}><PlayIcon class="entry-mark" /></Show>
                    </span>
                  </>}
                  actions={<>
                    <TreeAction label="Rename or move" onClick={() => props.onRenameFile(f)}><PencilIcon /></TreeAction>
                    <Show when={props.files.length > 1}>
                      <TreeAction label="Delete" onClick={() => props.onDeleteFile(f)}><Trash2Icon /></TreeAction>
                    </Show>
                  </>}
                />
              </ContextMenuTrigger>
              <ContextMenuContent class="explorer-menu is-wide">
                <MenuItem onSelect={() => props.onOpen(f.key)}>Open</MenuItem>
                <Show when={!isEntry()}><MenuItem onSelect={() => props.onSetEntry(f)}><PlayIcon />Run this file first</MenuItem></Show>
                <MenuSeparator />
                <MenuItem onSelect={() => props.onRenameFile(f)}><PencilIcon />Rename or move…</MenuItem>
                <MenuItem onSelect={() => void navigator.clipboard?.writeText(f.name).catch(() => {})}>Copy path</MenuItem>
                <Show when={props.files.length > 1}>
                  <MenuItem danger onSelect={() => props.onDeleteFile(f)}><Trash2Icon />Delete</MenuItem>
                </Show>
              </ContextMenuContent>
            </ContextMenu>
          );
        }}</For>
      </>
    );
  };

  return (
    <nav class="explorer" aria-label="Files">
      <div class="explorer-title"><span class="lp-label">Explorer</span></div>
      <div class="explorer-head">
        <span class="explorer-name">{props.title}</span>
        <TreeAction label="New file" onClick={() => props.onNewFile('')}><FilePlus2Icon /></TreeAction>
        <TreeAction label="New folder" onClick={() => props.onNewFolder('')}><FolderPlusIcon /></TreeAction>
        <TreeAction label="Collapse folders" onClick={() => props.onCollapseAll()}><ListCollapseIcon /></TreeAction>
      </div>
      <ContextMenu>
        <ContextMenuTrigger class="explorer-tree" role="tree" aria-label="Workspace files">
          <Level dir="" depth={0} />
        </ContextMenuTrigger>
        <ContextMenuContent class="explorer-menu">
          <MenuItem onSelect={() => props.onNewFile('')}><FilePlus2Icon />New file…</MenuItem>
          <MenuItem onSelect={() => props.onNewFolder('')}><FolderPlusIcon />New folder…</MenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </nav>
  );
}
