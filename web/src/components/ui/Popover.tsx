import { Popover as KPopover } from '@kobalte/core/popover';
import { type ComponentProps, type JSX } from 'solid-js';
import { cx } from '@/lib/utils';

/*
 *   <Popover open={open()} onOpenChange={setOpen} placement="bottom-start">
 *     <PopoverTrigger class={buttonClass('outline', 'sm')}>Pick</PopoverTrigger>
 *     <PopoverContent flush>…</PopoverContent>
 *   </Popover>
 */
export type PopoverProps = ComponentProps<typeof KPopover>;
export function Popover(props: PopoverProps) {
  return <KPopover gutter={4} {...props} />;
}
export const PopoverTrigger = KPopover.Trigger;
export const PopoverAnchor = KPopover.Anchor;

export function PopoverContent(props: {
  class?: string;
  /** No padding: for lists and command pickers that bring their own. */
  flush?: boolean;
  /** Return false to keep focus on the trigger when opening. */
  autoFocus?: boolean;
  style?: JSX.CSSProperties;
  children?: JSX.Element;
}) {
  return (
    <KPopover.Portal>
      <KPopover.Content
        class={cx('popover', props.flush && 'is-flush', props.class)}
        style={props.style}
        onOpenAutoFocus={e => { if (props.autoFocus === false) e.preventDefault(); }}
      >
        {props.children}
      </KPopover.Content>
    </KPopover.Portal>
  );
}
