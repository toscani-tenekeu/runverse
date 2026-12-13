import { createSignal, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { Button, Modal } from '@/components/ui';

interface Request {
  title: string;
  message?: string;
  value?: string; // present: ask for text; absent: just confirm
  hint?: string;
  confirmLabel: string;
  danger?: boolean;
  validate?: (value: string) => string | null;
  resolve: (value: string | null) => void;
}

type Options = Omit<Request, 'resolve' | 'confirmLabel'> & { confirmLabel?: string };

/**
 * In-page replacement for window.prompt / window.confirm, used through promises:
 *   const dialog = createDialog();
 *   const name = await dialog.prompt({ title: 'New file', value: 'main.py' });
 *   ...and render {dialog.view} once in the component's JSX.
 */
export function createDialog(): {
  prompt: (o: Options & { value: string }) => Promise<string | null>;
  confirm: (o: Options) => Promise<boolean>;
  view: JSX.Element;
} {
  const [req, setReq] = createSignal<Request | null>(null);
  const open = (o: Options, confirmLabel: string) =>
    new Promise<string | null>(resolve => setReq({ confirmLabel, ...o, resolve }));

  return {
    prompt: o => open(o, 'Create'),
    confirm: o => open(o, 'OK').then(v => v !== null),
    view: (
      <Show when={req()} keyed>
        {r => <DialogBox req={r} close={value => { r.resolve(value); setReq(null); }} />}
      </Show>
    ),
  };
}

function DialogBox(props: { req: Request; close: (value: string | null) => void }) {
  let input: HTMLInputElement | undefined;
  const req = props.req;
  const [value, setValue] = createSignal(req.value ?? '');
  const [error, setError] = createSignal<string | null>(null);
  const asking = req.value !== undefined;

  // Select the name but not the folder or the extension, like a file manager does. The dialog's focus trap
  // selects the whole field whenever it (re)focuses it, so apply this on every focus until the person types.
  let touched = false;
  const selectName = () => requestAnimationFrame(() => {
    const el = input;
    if (!el || touched) return;
    const base = el.value.lastIndexOf('/') + 1;
    const dot = el.value.lastIndexOf('.');
    el.setSelectionRange(base, dot > base ? dot : el.value.length);
  });
  onMount(() => {
    const t = setTimeout(() => input?.focus(), 30);
    onCleanup(() => clearTimeout(t));
  });

  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!asking) return props.close('');
    const v = value().trim();
    const problem = !v ? 'Enter a name.' : req.validate?.(v) ?? null;
    if (problem) { setError(problem); input?.focus(); return; }
    props.close(v);
  };

  return (
    <Modal
      title={req.title} description={req.message} onClose={() => props.close(null)}
      closeButton={false} autoFocus={!asking} class="prompt-dialog"
    >
      <form onSubmit={submit} class="prompt-form">
        <Show when={asking}>
          <div class="prompt-field">
            <input
              ref={input} value={value()} class="field prompt-input"
              onInput={e => { touched = true; setValue(e.currentTarget.value); setError(null); }}
              onFocus={selectName}
              spellcheck={false} autocomplete="off" aria-invalid={!!error()} aria-describedby="dialog-hint"
            />
            <p id="dialog-hint" class={error() ? 'danger-text' : 'muted'}>{error() ?? req.hint}</p>
          </div>
        </Show>
        <div class="modal-footer">
          <Button variant="ghost" size="sm" onClick={() => props.close(null)}>Cancel</Button>
          <Button type="submit" size="sm" variant={req.danger ? 'danger' : 'primary'} autofocus={!asking}>{req.confirmLabel}</Button>
        </div>
      </form>
    </Modal>
  );
}
