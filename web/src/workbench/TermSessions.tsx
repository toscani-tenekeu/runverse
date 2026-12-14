// The terminal panel's frame, shared by the snippet terminal (Terminal.tsx) and the project terminals
// (project/PtyTerminal.tsx): a slim title bar, and the list of sessions on the right, like VS Code.
import { For, Show, type JSX } from 'solid-js';
import { SquareTerminalIcon, Trash2Icon } from 'lucide-solid';
import { Tooltip } from '@/components/ui';
import { cx } from '@/lib/utils';

export interface TermSessionItem {
  key: number;
  title: string;
  busy?: boolean; // a command runs in it
  icon?: JSX.Element; // instead of the terminal icon (the dev server log)
}

/** The panel's title bar: the "Terminal" label, what the active session shows, then the panel's buttons. */
export function TermHead(props: { children?: JSX.Element; actions: JSX.Element }) {
  return (
    <div class="term-head">
      <span class="term-label">Terminal</span>
      {props.children}
      <span class="term-head-gap" />
      <div class="term-actions">{props.actions}</div>
    </div>
  );
}

/** The sessions, one row each, with a button to end it. Shown once there is more than one. */
export function TermSessions(props: {
  items: TermSessionItem[];
  active: number;
  onSelect: (key: number) => void;
  onClose: (key: number) => void;
}) {
  return (
    <div class="term-sessions" role="tablist" aria-label="Terminal sessions" aria-orientation="vertical">
      <For each={props.items}>{s => (
        <div class={cx('term-session', s.key === props.active && 'is-active')}>
          <button
            type="button" role="tab" class="term-session-main" aria-selected={s.key === props.active} title={s.title}
            onClick={() => props.onSelect(s.key)}
          >
            <span class="term-session-icon">{s.icon ?? <SquareTerminalIcon />}</span>
            <span class="term-session-name">{s.title}</span>
            <Show when={s.busy}><span class="lp-dot busy" aria-label="Running" /></Show>
          </button>
          <Tooltip content="Kill terminal" side="bottom">
            <button
              type="button" class="term-session-kill" aria-label={`Kill ${s.title}`}
              onClick={e => { e.stopPropagation(); props.onClose(s.key); }}
            ><Trash2Icon /></button>
          </Tooltip>
        </div>
      )}</For>
    </div>
  );
}
