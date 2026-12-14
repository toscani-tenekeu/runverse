// Dialogs of the project screens: keep it longer, the recovery key, import a project, dev server settings.
import { createSignal, For, Show } from 'solid-js';
import { DownloadIcon, LoaderCircleIcon } from 'lucide-solid';
import { Button, CopyButton, Modal, toast } from '@/components/ui';
import { formatDate } from '@/lib/format';
import { cx } from '@/lib/utils';
import { linkUrl, rememberLink, updateLink } from '../links';
import { claimWorkspace, extendWorkspace, saveDev, type DevInfo } from './api';
import './project.css';

const DAY = 86_400_000;

/** "6 days left", "5 hours left", "Expires in 20 minutes". */
export function timeLeft(expiresAt: number, now = Date.now()) {
  const ms = expiresAt - now;
  if (ms <= 0) return 'Expired';
  const days = Math.round(ms / DAY);
  if (ms >= DAY) return `${days} day${days === 1 ? '' : 's'} left`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'} left`;
  const mins = Math.max(1, Math.floor(ms / 60_000));
  return `Expires in ${mins} minute${mins === 1 ? '' : 's'}`;
}

/** "just now", "3 hours ago", "2 days ago". */
export function ago(at: number | undefined, now = Date.now()) {
  if (!at) return 'Never';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'Just now';
  const units: [number, string][] = [[86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  for (const [n, name] of units) if (s >= n) { const v = Math.floor(s / n); return `${v} ${name}${v === 1 ? '' : 's'} ago`; }
  return 'Just now';
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

const CHOICES = [{ days: 1, label: '1 more day' }, { days: 7, label: '7 more days' }, { days: 30, label: 'As long as possible' }];

/** Extend a project before it expires: a few more days, never past `maxDays` from today. */
export function ExtendDialog(props: {
  id: string; expiresAt: number; maxDays: number; onClose: () => void; onExtended: (expiresAt: number) => void;
}) {
  // The choices are worked out once, when the dialog opens.
  const now = Date.now();
  const cap = now + props.maxDays * DAY;
  const options = CHOICES.map(c => ({ ...c, until: Math.min(Math.max(props.expiresAt, now) + c.days * DAY, cap) }))
    .filter((c, i, all) => all.findIndex(x => x.until === c.until) === i);
  const gains = (until: number) => until > props.expiresAt + 60_000;
  const [pick, setPick] = createSignal(options.find(o => gains(o.until))?.days ?? 0);
  const [busy, setBusy] = createSignal(false);
  const atMax = () => props.expiresAt >= cap - 60 * 60_000;

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!pick() || busy()) return;
    setBusy(true);
    try {
      const r = await extendWorkspace(props.id, pick());
      updateLink(props.id, { expiresAt: r.expiresAt });
      props.onExtended(r.expiresAt);
      toast(`Kept until ${formatDate(r.expiresAt)}`);
      props.onClose();
    } catch (err) {
      toast(errorText(err, 'Could not extend it.'));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Keep this project longer" onClose={props.onClose}
      description={`The link works until ${formatDate(props.expiresAt)} (${timeLeft(props.expiresAt).toLowerCase()}). A project can be kept at most ${props.maxDays} days from today.`}
      footer={<>
        <Button variant="outline" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" type="submit" form="rv-extend" disabled={!pick() || busy() || atMax()}>
          <Show when={busy()}><LoaderCircleIcon class="spin" /></Show>Extend
        </Button>
      </>}
    >
      <Show when={!atMax()} fallback={<p class="muted project-dialog-text">This project already lives as long as it can. Try again in a few days.</p>}>
        <form id="rv-extend" onSubmit={submit} class="extend-options" role="radiogroup" aria-label="How much longer">
          <For each={options}>{o => (
            <label class={cx('extend-option', pick() === o.days && 'is-picked', !gains(o.until) && 'is-disabled')}>
              <input type="radio" name="days" checked={pick() === o.days} disabled={!gains(o.until)} onChange={() => setPick(o.days)} />
              <span class="extend-label">{o.label}</span>
              <span class="extend-until">until {formatDate(o.until)}</span>
            </label>
          )}</For>
        </form>
      </Show>
    </Modal>
  );
}

/** The link and the key together, as "Copy link and key" puts them on the clipboard. */
export const linkAndKeyText = (id: string, key: string) => `Link: ${linkUrl(id)}\nRecovery key: ${key}\n`;

export const recoveryText = (id: string, key: string, name: string) => [
  `Runverse project link and recovery key`,
  ``,
  `Project:      ${name}`,
  `Link:         ${linkUrl(id)}`,
  `Recovery key: ${key}`,
  ``,
  `To use this project from another browser, open ${location.origin}/editor,`,
  `choose "Import a project" and paste the link and the recovery key.`,
  `Anyone with both can edit and delete the project: keep this file private.`,
  ``,
].join('\n');

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The owner's link and recovery key: together they restore ownership in another browser. */
export function RecoveryKeyDialog(props: { id: string; token: string; name: string; onClose: () => void }) {
  const close = () => { updateLink(props.id, { keyShown: true }); props.onClose(); };
  return (
    <Modal
      title="Save your link and recovery key" onClose={close}
      description="This browser is the only one that can edit this project. Save the link and the key together: with both you can get it back in another browser, or after clearing this one."
      footer={<Button size="sm" onClick={close}>I saved it</Button>}
    >
      <div class="project-dialog-body">
        <div class="key-field">
          <span class="lp-label">Link</span>
          <code class="key-value truncate">{linkUrl(props.id)}</code>
        </div>
        <div class="key-field">
          <span class="lp-label">Recovery key</span>
          <code class="key-value is-key" data-testid="recovery-key">{props.token}</code>
        </div>
        <div class="key-actions">
          <CopyButton text={linkAndKeyText(props.id, props.token)} label="Copy link and key" />
          <Button variant="outline" size="xs" onClick={() => download(`runverse-${props.id}-link-and-recovery-key.txt`, recoveryText(props.id, props.token, props.name))}>
            <DownloadIcon />Download link and key
          </Button>
        </div>
        <p class="muted project-dialog-note">Anyone with the link and the key can edit and delete the project. Keep them private; Runverse can't show the key to anyone else.</p>
      </div>
    </Modal>
  );
}

/** The project id in a pasted link (https://…/s/ab12cd34), or the id itself. */
export const idFromLink = (s: string) => /(?:^|\/s\/)([a-z0-9]{8})\/?(?:[?#].*)?$/i.exec(s.trim())?.[1]?.toLowerCase() ?? null;

/** "Import a project": link + recovery key -> this browser becomes an owner too. */
export function ImportProjectDialog(props: { onClose: () => void; onImported?: (id: string) => void }) {
  const [link, setLink] = createSignal('');
  const [key, setKey] = createSignal('');
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (busy()) return;
    const id = idFromLink(link());
    if (!id) { setError('Paste the project link, like ' + linkUrl('ab12cd34') + '.'); return; }
    const k = key().trim().replace(/^Recovery key:\s*/i, '');
    if (!/^[A-Za-z0-9_-]{24,64}$/.test(k)) { setError('That does not look like a recovery key.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await claimWorkspace(id, k);
      rememberLink({ id, language: r.template.name, expiresAt: r.expiresAt, token: k, workspace: true, keyShown: true });
      toast(`${r.template.name} project imported.`);
      props.onImported?.(id);
      props.onClose();
    } catch (err) {
      setError(errorText(err, 'Could not import it.'));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Import a project" onClose={props.onClose}
      description="Paste a project's link and its recovery key to edit it from this browser."
      footer={<>
        <Button variant="outline" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" type="submit" form="rv-import-project" disabled={busy()}>
          <Show when={busy()}><LoaderCircleIcon class="spin" /></Show>Import
        </Button>
      </>}
    >
      <form id="rv-import-project" onSubmit={submit} class="project-dialog-body">
        <label class="key-field">
          <span class="lp-label">Project link</span>
          <input
            class="field field-sm mono" value={link()} onInput={e => setLink(e.currentTarget.value)}
            placeholder={linkUrl('ab12cd34')} autofocus spellcheck={false}
          />
        </label>
        <label class="key-field">
          <span class="lp-label">Recovery key</span>
          <input class="field field-sm mono" value={key()} onInput={e => setKey(e.currentTarget.value)} spellcheck={false} autocomplete="off" />
        </label>
        <Show when={error()}>
          <p class="project-dialog-error" role="alert"><span class="lp-dot bad" />{error()}</p>
        </Show>
      </form>
    </Modal>
  );
}

/** Dev server settings: "Start on open" and the command it runs. */
export function DevServerDialog(props: {
  id: string; dev: DevInfo; onClose: () => void; onSaved: (s: { autostart: boolean; command: string }) => void;
}) {
  const [autostart, setAutostart] = createSignal(props.dev.autostart);
  const [command, setCommand] = createSignal(props.dev.command);
  const [busy, setBusy] = createSignal(false);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      props.onSaved(await saveDev(props.id, { autostart: autostart(), command: command() }));
      props.onClose();
    } catch (err) {
      toast(errorText(err, 'Could not save.'));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Dev server" onClose={props.onClose}
      description="The dev server runs in the background: it keeps running when you close its terminal tab, until you stop it or the workspace sleeps."
      footer={<>
        <Button variant="outline" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" type="submit" form="rv-dev-settings" disabled={busy() || (autostart() && !command().trim())}>Save</Button>
      </>}
    >
      <form id="rv-dev-settings" onSubmit={submit} class="project-dialog-body is-roomy">
        <label class="key-field">
          <span class="lp-label">Command</span>
          <input
            class="field field-sm mono" value={command()} onInput={e => setCommand(e.currentTarget.value)}
            spellcheck={false} placeholder={props.dev.defaultCommand}
          />
          <Show when={props.dev.defaultCommand && command().trim() !== props.dev.defaultCommand}>
            <button type="button" class="dev-default" onClick={() => setCommand(props.dev.defaultCommand)}>
              Use the default: <code>{props.dev.defaultCommand}</code>
            </button>
          </Show>
        </label>
        <div class="dev-autostart">
          <label for="rv-dev-autostart" class="dev-autostart-text">
            <span class="dev-autostart-title">Start on open</span>
            <span class="muted">Runs the command whenever the workspace starts, also after it slept.</span>
          </label>
          <input
            id="rv-dev-autostart" type="checkbox" role="switch" class="switch"
            checked={autostart()} onChange={e => setAutostart(e.currentTarget.checked)}
          />
        </div>
      </form>
    </Modal>
  );
}
