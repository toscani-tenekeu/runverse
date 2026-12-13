import { createEffect, createMemo, For, Index, on, Show } from 'solid-js';
import { ChevronRightIcon, PlayIcon, PlusIcon, XIcon } from 'lucide-solid';
import { cx } from '@/lib/utils';
import { base, parent, type FileTab } from './workbench/files';
import { FileIcon } from './workbench/FileIcon';
import './workspace.css';

export interface EditorTabsProps {
  files: FileTab[]; // every file, to know the entry file and to tell same-named tabs apart
  openKeys: string[];
  activeKey: string;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onNew: () => void;
}

/** The open files as VS Code-style tabs: click to switch, middle-click or × to close. */
export function EditorTabs(props: EditorTabsProps) {
  let strip!: HTMLDivElement;
  const open = createMemo(() =>
    props.openKeys.map(k => props.files.find(f => f.key === k)).filter((f): f is FileTab => !!f));
  const entry = () => props.files[0];

  // Keep the active tab in view when there are many.
  createEffect(on(() => [props.activeKey, props.openKeys.length], () => {
    strip.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }));

  return (
    <div class="editor-tabs">
      <div
        ref={strip} role="tablist" aria-label="Open files" class="editor-tabs-strip"
        onWheel={e => { if (e.deltaY) strip.scrollLeft += e.deltaY; }}
      >
        <For each={open()}>{f => {
          const selected = () => f.key === props.activeKey;
          const dup = () => open().some(o => o !== f && base(o.name) === base(f.name));
          return (
            <div
              role="presentation" class={cx('editor-tab', selected() && 'is-active')}
              onMouseDown={e => { if (e.button === 1) { e.preventDefault(); if (open().length > 1) props.onClose(f.key); } }}
            >
              <button
                type="button" role="tab" aria-selected={selected()} title={f.name} class="editor-tab-main"
                onClick={() => props.onSelect(f.key)}
              >
                <span class="entry-icon">
                  <FileIcon name={f.name} />
                  <Show when={f === entry()}><PlayIcon aria-label="Entry file" class="entry-mark" /></Show>
                </span>
                <span class="editor-tab-name">{base(f.name)}</span>
                <Show when={dup()}><span class="editor-tab-folder">{parent(f.name)}</span></Show>
              </button>
              <button
                type="button" class="editor-tab-close" aria-label={`Close ${f.name}`} title="Close"
                disabled={open().length < 2} onClick={() => props.onClose(f.key)}
              ><XIcon /></button>
            </div>
          );
        }}</For>
      </div>
      <button type="button" class="editor-tabs-new" title="New file" aria-label="New file" onClick={() => props.onNew()}>
        <PlusIcon />
      </button>
    </div>
  );
}

/** The path of the open file above the code, like VS Code's breadcrumbs. */
export function Breadcrumbs(props: { path: string }) {
  const parts = () => props.path.split('/');
  return (
    <div class="breadcrumbs" aria-label="File path">
      <Index each={parts()}>{(part, i) => (
        <span class="breadcrumb">
          <Show when={i > 0}><ChevronRightIcon class="breadcrumb-sep" /></Show>
          <Show when={i === parts().length - 1} fallback={<span>{part()}</span>}>
            <span class="breadcrumb-file"><FileIcon name={part()} />{part()}</span>
          </Show>
        </span>
      )}</Index>
    </div>
  );
}
