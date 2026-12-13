import { SearchIcon } from 'lucide-solid';
import { createEffect, createMemo, createSignal, For, on, onMount, Show, type JSX } from 'solid-js';
import { cx } from '@/lib/utils';

export type CommandEntry = {
  id: string;
  /** What the search matches, and the default content. */
  label: string;
  /** Extra words that should also match (file paths, ids, synonyms). */
  keywords?: string;
  /** Entries with the same group sit under one heading; keep them adjacent. */
  group?: string;
  /** Draw a line above this entry (when the search is empty). */
  separator?: boolean;
  disabled?: boolean;
  /** Custom content of the row; defaults to the label. */
  content?: () => JSX.Element;
  onSelect: () => void;
};

export type CommandListProps = {
  items: CommandEntry[];
  placeholder?: string;
  empty?: string;
  /** Smaller rows, for pickers inside popovers. */
  compact?: boolean;
  /** Focus the search field on mount (default true). */
  autofocus?: boolean;
  class?: string;
  listStyle?: JSX.CSSProperties;
  /**
   * Custom matching: a score for an entry against the trimmed, lower-cased query (0 hides it). Within a group,
   * higher scores come first. Defaults to "every word appears in the label or keywords".
   */
  match?: (entry: CommandEntry, query: string) => number;
};

const matches = (entry: CommandEntry, words: string[]) => {
  const hay = `${entry.label} ${entry.keywords ?? ''}`.toLowerCase();
  return words.every(w => hay.includes(w));
};

/** A search field over a keyboard-navigable list: the command palette, the language picker. */
export function CommandList(props: CommandListProps) {
  const [query, setQuery] = createSignal('');
  const [selected, setSelected] = createSignal(0);
  let input!: HTMLInputElement;
  let list!: HTMLDivElement;

  const visible = createMemo(() => {
    const q = query().toLowerCase().trim();
    const score = props.match;
    if (score && q) {
      const scored = props.items.map((e, i) => ({ e, i, s: score(e, q) })).filter(x => x.s > 0);
      const groups = [...new Set(scored.map(x => x.e.group))];
      return scored
        .sort((a, b) => groups.indexOf(a.e.group) - groups.indexOf(b.e.group) || b.s - a.s || a.i - b.i)
        .map(x => x.e);
    }
    const words = q.split(/\s+/).filter(Boolean);
    return words.length ? props.items.filter(e => matches(e, words)) : props.items;
  });
  const enabled = createMemo(() => visible().filter(e => !e.disabled));
  const current = () => enabled()[selected()];

  createEffect(on(query, () => setSelected(0), { defer: true }));
  createEffect(on(current, entry => {
    if (entry) list.querySelector(`[data-command-id="${CSS.escape(entry.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }));
  onMount(() => { if (props.autofocus !== false) input.focus(); });

  const move = (by: number) => {
    const n = enabled().length;
    if (n) setSelected(i => (i + by + n) % n);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Home') { e.preventDefault(); setSelected(0); }
    else if (e.key === 'End') { e.preventDefault(); setSelected(enabled().length - 1); }
    else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); current()?.onSelect(); }
  };

  return (
    <div class={cx('command', props.compact && 'is-compact', props.class)} onKeyDown={onKeyDown}>
      <label class="command-search">
        <SearchIcon />
        <input
          ref={input}
          class="command-input"
          placeholder={props.placeholder ?? 'Search…'}
          value={query()}
          onInput={e => setQuery(e.currentTarget.value)}
          role="combobox"
          aria-expanded="true"
          aria-controls="command-list"
          aria-activedescendant={current() ? `command-${current()!.id}` : undefined}
          autocomplete="off"
          spellcheck={false}
        />
      </label>
      <div ref={list} class="command-list" role="listbox" id="command-list" style={props.listStyle}>
        <Show when={visible().length} fallback={<div class="command-empty">{props.empty ?? 'Nothing matches.'}</div>}>
          <For each={visible()}>
            {(entry, i) => {
              const prev = () => visible()[i() - 1];
              const newGroup = () => entry.group !== prev()?.group;
              return (
                <>
                  <Show when={(entry.separator && !query()) || (newGroup() && i() > 0 && !entry.group)}>
                    <div class="command-separator" role="separator" />
                  </Show>
                  <Show when={newGroup() && entry.group}><div class="command-heading">{entry.group}</div></Show>
                  <div
                    id={`command-${entry.id}`}
                    data-command-id={entry.id}
                    role="option"
                    aria-selected={current() === entry}
                    aria-disabled={entry.disabled}
                    class={cx('command-item', current() === entry && 'is-selected', entry.disabled && 'is-disabled')}
                    onPointerMove={() => { const at = enabled().indexOf(entry); if (at >= 0 && at !== selected()) setSelected(at); }}
                    onClick={() => { if (!entry.disabled) entry.onSelect(); }}
                  >
                    {entry.content ? entry.content() : entry.label}
                  </div>
                </>
              );
            }}
          </For>
        </Show>
      </div>
    </div>
  );
}
