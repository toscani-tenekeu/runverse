// Rows and row buttons of a file tree, shared by the snippet explorer and the project explorer.
import { For, type JSX } from 'solid-js';
import { Tooltip } from '@/components/ui';
import { cx } from '@/lib/utils';

const INDENT = 12; // px per level

/** A small icon button for the explorer header and row actions. */
export function TreeAction(props: { label: string; onClick: () => void; children: JSX.Element }) {
  return (
    <Tooltip content={props.label} side="bottom">
      <button
        type="button" class="tree-action" aria-label={props.label}
        onClick={e => { e.stopPropagation(); props.onClick(); }}
      >{props.children}</button>
    </Tooltip>
  );
}

/** One row of the tree. Indent guides are drawn per level, like VS Code. */
export function TreeRow(props: {
  depth: number; active?: boolean; onClick: () => void; label: string; icon: JSX.Element; actions?: JSX.Element;
  expanded?: boolean; title: string;
}) {
  return (
    <div
      role="treeitem" aria-selected={props.active} aria-expanded={props.expanded} tabIndex={0} title={props.title}
      onClick={() => props.onClick()}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onClick(); } }}
      class={cx('tree-row', props.active && 'is-active')}
      style={{ 'padding-left': `${6 + props.depth * INDENT}px` }}
    >
      <For each={Array.from({ length: props.depth })}>{(_, i) => (
        <span aria-hidden="true" class="tree-guide" style={{ left: `${12 + i() * INDENT}px` }} />
      )}</For>
      {props.icon}
      <span class="tree-label">{props.label}</span>
      <span class="tree-actions">{props.actions}</span>
    </div>
  );
}
