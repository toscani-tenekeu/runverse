import type { JSX } from 'solid-js';
import { Tooltip } from '@/components/ui';
import { cx } from '@/lib/utils';

/** A small round icon button for panel headers (terminal, output, preview). */
export function PanelAction(props: {
  label: string; onClick: () => void; children: JSX.Element; disabled?: boolean; pressed?: boolean; class?: string;
  keepFocus?: boolean; // the terminal leaves focus alone after this button (it hides the panel)
}) {
  return (
    <Tooltip content={props.label} side="bottom">
      <button
        type="button" aria-label={props.label} onClick={() => props.onClick()} disabled={props.disabled}
        aria-pressed={props.pressed} data-keep-focus={props.keepFocus || undefined}
        class={cx('panel-action', props.class)}
      >{props.children}</button>
    </Tooltip>
  );
}
