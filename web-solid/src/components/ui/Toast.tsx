import { CircleCheckIcon, InfoIcon, OctagonXIcon, TriangleAlertIcon } from 'lucide-solid';
import { For, Match, Switch } from 'solid-js';
import { createStore, produce } from 'solid-js/store';
import { Portal } from 'solid-js/web';

type Kind = 'default' | 'success' | 'error' | 'warning' | 'info';
type Item = { id: number; kind: Kind; message: string };
type Options = { /** Milliseconds on screen; default 4000. */ duration?: number };

const [items, setItems] = createStore<Item[]>([]);
let nextId = 1;

function push(kind: Kind, message: string, options?: Options) {
  const id = nextId++;
  setItems(produce(list => { list.push({ id, kind, message }); if (list.length > 4) list.shift(); }));
  setTimeout(() => dismiss(id), options?.duration ?? 4000);
  return id;
}

export function dismiss(id: number) {
  setItems(list => list.filter(t => t.id !== id));
}

/** Show a short message in the corner: toast('Copied'), toast.success('Saved'), toast.error(e.message). */
export const toast = Object.assign((message: string, options?: Options) => push('default', message, options), {
  success: (message: string, options?: Options) => push('success', message, options),
  error: (message: string, options?: Options) => push('error', message, options),
  warning: (message: string, options?: Options) => push('warning', message, options),
  info: (message: string, options?: Options) => push('info', message, options),
});

/** Render once, in the app shell. */
export function Toaster() {
  return (
    <Portal>
      <section class="toaster" aria-live="polite" aria-label="Notifications">
        <For each={items}>
          {t => (
            <div class={`toast is-${t.kind}`} role="status" onClick={() => dismiss(t.id)}>
              <Switch>
                <Match when={t.kind === 'success'}><CircleCheckIcon /></Match>
                <Match when={t.kind === 'error'}><OctagonXIcon /></Match>
                <Match when={t.kind === 'warning'}><TriangleAlertIcon /></Match>
                <Match when={t.kind === 'info'}><InfoIcon /></Match>
              </Switch>
              <span class="toast-text">{t.message}</span>
            </div>
          )}
        </For>
      </section>
    </Portal>
  );
}
