import { children, createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';

// Hovering from one tooltip trigger to the next shows the next one at once, like a toolbar should.
let lastHidden = 0;
const DELAY = 400;
const SKIP = 300;

export type TooltipProps = {
  /** What the bubble says. Nothing shows when empty. */
  content: JSX.Element;
  side?: 'top' | 'bottom' | 'left' | 'right';
  /** Exactly one element: the trigger. The tooltip attaches listeners to it; no wrapper is rendered. */
  children: JSX.Element;
};

/** A hover/focus label for the single element it wraps. */
export function Tooltip(props: TooltipProps) {
  const resolved = children(() => props.children);
  const [anchor, setAnchor] = createSignal<DOMRect>();
  let bubble: HTMLDivElement | undefined;
  let timer: number | undefined;

  const show = (el: HTMLElement) => {
    clearTimeout(timer);
    const wait = Date.now() - lastHidden < SKIP ? 0 : DELAY;
    timer = window.setTimeout(() => setAnchor(el.getBoundingClientRect()), wait);
  };
  const hide = () => {
    clearTimeout(timer);
    if (anchor()) lastHidden = Date.now();
    setAnchor(undefined);
  };

  createEffect(() => {
    const el = resolved.toArray().find((n): n is HTMLElement => n instanceof HTMLElement);
    if (!el) return;
    const enter = () => show(el);
    el.addEventListener('pointerenter', enter);
    el.addEventListener('pointerleave', hide);
    el.addEventListener('pointerdown', hide);
    el.addEventListener('focusin', enter);
    el.addEventListener('focusout', hide);
    onCleanup(() => {
      el.removeEventListener('pointerenter', enter);
      el.removeEventListener('pointerleave', hide);
      el.removeEventListener('pointerdown', hide);
      el.removeEventListener('focusin', enter);
      el.removeEventListener('focusout', hide);
      hide();
    });
  });

  // Place the bubble once it has a size, flipping to the other side and clamping to the viewport.
  createEffect(() => {
    const r = anchor();
    if (!r || !bubble) return;
    const b = bubble.getBoundingClientRect();
    const gap = 6;
    let side = props.side ?? 'top';
    if (side === 'top' && r.top - b.height - gap < 0) side = 'bottom';
    else if (side === 'bottom' && r.bottom + b.height + gap > innerHeight) side = 'top';
    let x = side === 'left' ? r.left - b.width - gap : side === 'right' ? r.right + gap : r.left + r.width / 2 - b.width / 2;
    let y = side === 'top' ? r.top - b.height - gap : side === 'bottom' ? r.bottom + gap : r.top + r.height / 2 - b.height / 2;
    x = Math.max(4, Math.min(x, innerWidth - b.width - 4));
    y = Math.max(4, Math.min(y, innerHeight - b.height - 4));
    bubble.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  });

  return (
    <>
      {resolved()}
      <Show when={anchor() && props.content}>
        <Portal>
          <div ref={bubble} role="tooltip" class="tooltip" style={{ top: 0, left: 0 }}>
            {props.content}
          </div>
        </Portal>
      </Show>
    </>
  );
}
