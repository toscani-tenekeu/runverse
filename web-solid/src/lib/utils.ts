/** Joins the truthy class names: `cx('btn', active() && 'is-active')`. For many toggles prefer Solid's classList. */
export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/**
 * An imperative handle passed up through `ref` (a Solid component's `ref` prop is a callback):
 * the parent writes `let term!: PtyTerminalHandle; <PtyTerminal ref={term} />`, the child calls
 * `exposeHandle(props.ref, { focus, type })` once while it is created.
 */
export type HandleRef<T> = T | ((handle: T) => void) | undefined;

export function exposeHandle<T>(ref: HandleRef<T>, handle: T) {
  if (typeof ref === 'function') (ref as (handle: T) => void)(handle);
}
