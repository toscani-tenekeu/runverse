import { Dialog } from '@kobalte/core/dialog';
import { XIcon } from 'lucide-solid';
import { Show, splitProps, type JSX } from 'solid-js';
import { cx } from '@/lib/utils';

type FocusHandlers = {
  /** Return false to keep focus where it is when the dialog opens (Kobalte focuses the first field otherwise). */
  autoFocus?: boolean;
};

export type ModalProps = FocusHandlers & {
  title: string;
  description?: string;
  /** Called when Escape, the close button or a click outside dismisses the modal. */
  onClose: () => void;
  footer?: JSX.Element;
  class?: string;
  /** Show the × in the corner (default true). */
  closeButton?: boolean;
  /** Defaults to true: a modal is usually rendered only while it should be open (`<Show when={…}><Modal/></Show>`). */
  open?: boolean;
  children?: JSX.Element;
};

/** A centred dialog with a title, optional description, body and footer. */
export function Modal(props: ModalProps) {
  return (
    <Dialog open={props.open ?? true} onOpenChange={o => { if (!o) props.onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay class="overlay" />
        <Dialog.Content
          class={cx('modal', props.class)}
          onOpenAutoFocus={e => { if (props.autoFocus === false) e.preventDefault(); }}
        >
          <div class="modal-header">
            <Dialog.Title class="modal-title">{props.title}</Dialog.Title>
            <Dialog.Description class={props.description ? 'modal-description' : 'sr-only'}>
              {props.description ?? props.title}
            </Dialog.Description>
          </div>
          {props.children}
          <Show when={props.footer}><div class="modal-footer">{props.footer}</div></Show>
          <Show when={props.closeButton !== false}>
            <Dialog.CloseButton class="modal-close" aria-label="Close"><XIcon /></Dialog.CloseButton>
          </Show>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog>
  );
}

export type DrawerProps = FocusHandlers & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: 'left' | 'right' | 'top' | 'bottom';
  /** For screen readers; drawers carry no visible header. */
  title: string;
  class?: string;
  children?: JSX.Element;
};

/** A modal panel attached to one edge of the screen (mobile file tree, panels). */
export function Drawer(props: DrawerProps) {
  const [local] = splitProps(props, ['side', 'class']);
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay class="overlay" />
        <Dialog.Content
          class={cx('drawer', local.class)}
          data-side={local.side ?? 'left'}
          onOpenAutoFocus={e => { if (props.autoFocus === false) e.preventDefault(); }}
        >
          <Dialog.Title class="sr-only">{props.title}</Dialog.Title>
          {props.children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog>
  );
}
