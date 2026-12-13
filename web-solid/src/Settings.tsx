import { createAsync, revalidate } from '@solidjs/router';
import {
  FileArchiveIcon, FilePlus2Icon, FolderInputIcon, MinusIcon, MoonIcon, PlusIcon, SunIcon, Trash2Icon,
} from 'lucide-solid';
import { createSignal, For, Show, type JSX } from 'solid-js';
import { Button, CopyButton, Modal } from '@/components/ui';
import { formatDate } from '@/lib/format';
import { authQuery, deleteSharedLink, signOut } from './api';
import { forgetLink, linkUrl, sharedLinks, type SharedLink } from './links';
import { FONT_MAX, FONT_MIN, editorPrefs, setPrefs } from './prefs';
import { isDark, setTheme } from './theme';
import { mod } from './workbench/keys';
import './account/settings.css';

export const SHORTCUTS: [string, string][] = [
  [`${mod}+Enter`, 'Run'],
  [`${mod}+P`, 'Go to file or run a command'],
  [`${mod}+B`, 'Show or hide the file explorer'],
  [`${mod}+\\`, 'Show or hide the output panel'],
  ['Ctrl+`', 'Show or hide the terminal'],
  [`${mod}+.`, 'Focus mode (code only)'],
  [`${mod}+,`, 'Settings'],
];

function Section(props: { title: string; children: JSX.Element }) {
  return (
    <section class="settings-section">
      <h3 class="lp-label">{props.title}</h3>
      {props.children}
    </section>
  );
}

function Row(props: { label: JSX.Element; children: JSX.Element }) {
  return <div class="settings-row">{props.label}{props.children}</div>;
}

const THEMES = [['light', SunIcon], ['dark', MoonIcon]] as const;

export function SettingsDialog(props: { onClose: () => void; onError: (message: string) => void }) {
  // Errors count as "no account section": the auth gate already handles an unreachable server.
  const auth = createAsync(() => authQuery().catch(() => undefined));
  const [leaving, setLeaving] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);

  const leave = async () => {
    setLeaving(true);
    try {
      await signOut();
      await revalidate(authQuery.key);
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e));
    } finally {
      setLeaving(false);
    }
  };

  const remove = async (link: SharedLink) => {
    setRemoving(true);
    try {
      await deleteSharedLink(link.id, link.token);
      forgetLink(link.id);
    } catch (e) {
      // Already gone on the server (expired or deleted elsewhere): drop it from the list as well.
      forgetLink(link.id);
      props.onError(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <Modal title="Settings" onClose={props.onClose} footer={<Button size="sm" onClick={props.onClose}>Done</Button>}>
      <Section title="Appearance">
        <Row label="Theme">
          <div class="theme-choice" role="radiogroup" aria-label="Theme">
            <For each={THEMES}>{([theme, Icon]) => (
              <button
                type="button" role="radio" class="theme-option"
                aria-checked={isDark() === (theme === 'dark')} onClick={() => setTheme(theme)}
              ><Icon />{theme}</button>
            )}</For>
          </div>
        </Row>
      </Section>

      <Section title="Editor">
        <Row label="Font size">
          <div class="font-size">
            <Button
              variant="outline" size="icon-xs" aria-label="Smaller text"
              disabled={editorPrefs().fontSize <= FONT_MIN} onClick={() => setPrefs({ fontSize: editorPrefs().fontSize - 1 })}
            ><MinusIcon /></Button>
            <output aria-live="polite">{editorPrefs().fontSize} px</output>
            <Button
              variant="outline" size="icon-xs" aria-label="Larger text"
              disabled={editorPrefs().fontSize >= FONT_MAX} onClick={() => setPrefs({ fontSize: editorPrefs().fontSize + 1 })}
            ><PlusIcon /></Button>
          </div>
        </Row>
        <Row label={<label for="pref-wrap">Wrap long lines</label>}>
          <input
            id="pref-wrap" type="checkbox" role="switch" class="switch"
            checked={editorPrefs().wrap} onChange={e => setPrefs({ wrap: e.currentTarget.checked })}
          />
        </Row>
      </Section>

      <Section title="Active share links">
        <Show
          when={sharedLinks().length}
          fallback={<p class="settings-note">No active links. Links you create with Share appear here until they expire.</p>}
        >
          <ul class="settings-list">
            <For each={sharedLinks()}>{link => (
              <li class="share-link">
                <div class="share-link-text">
                  <a class="truncate" href={linkUrl(link.id)} target="_blank" rel="noreferrer">{linkUrl(link.id)}</a>
                  <span>{link.language}, available until {formatDate(link.expiresAt)}</span>
                </div>
                <CopyButton text={linkUrl(link.id)} />
                <Button
                  variant="ghost" size="icon-xs" class="danger-text" aria-label="Delete link" title="Delete link"
                  disabled={removing()} onClick={() => void remove(link)}
                ><Trash2Icon /></Button>
              </li>
            )}</For>
          </ul>
        </Show>
      </Section>

      <Show when={auth()?.authEnabled}>
        <Section title="Account">
          <Row label={<span>Signed in as <strong>{auth()?.username}</strong></span>}>
            <Button variant="outline" size="xs" disabled={leaving()} onClick={() => void leave()}>Sign out</Button>
          </Row>
        </Section>
      </Show>

      <Section title="Keyboard shortcuts">
        <dl class="shortcuts">
          <For each={SHORTCUTS}>{([keys, what]) => (
            <>
              <dt><For each={keys.split('+')}>{k => <kbd class="kbd">{k}</kbd>}</For></dt>
              <dd>{what}</dd>
            </>
          )}</For>
        </dl>
      </Section>

      <p class="settings-version">
        Runverse {__RUNVERSE_VERSION__}{__RUNVERSE_COMMIT__ && ` · ${__RUNVERSE_COMMIT__}`}
      </p>
    </Modal>
  );
}

export function ShareDialog(props: { id: string; expiresAt: number; onClose: () => void }) {
  const url = () => linkUrl(props.id);
  return (
    <Modal
      title="Your link is ready"
      description={`Anyone with this link can open a copy of your workspace until ${formatDate(props.expiresAt)}.`}
      onClose={props.onClose} footer={<Button size="sm" onClick={props.onClose}>Done</Button>}
    >
      <div class="share-url">
        <input readOnly value={url()} aria-label="Share link" class="field field-sm" onFocus={e => e.currentTarget.select()} />
        <CopyButton text={url()} />
      </div>
    </Modal>
  );
}

// "What do you want to import?": each choice opens the matching file picker.
export type ImportKind = 'files' | 'folder' | 'workspace';

const IMPORT_OPTIONS = [
  { kind: 'files', title: 'Files', icon: FilePlus2Icon, hint: 'One or more text files, up to 1 MB each. Compressed files are not accepted.' },
  { kind: 'folder', title: 'Folder', icon: FolderInputIcon, hint: 'A whole folder with its subfolders, up to 100 MB. Compressed and non-text files are skipped.' },
  { kind: 'workspace', title: 'Workspace', icon: FileArchiveIcon, hint: 'A .zip you exported from Runverse. It replaces everything in the editor.' },
] as const;

export function ImportDialog(props: { onChoose: (kind: ImportKind) => void; onClose: () => void }) {
  return (
    <Modal title="Import" description="What do you want to bring in?" onClose={props.onClose}>
      <div class="import-options">
        <For each={IMPORT_OPTIONS}>{o => (
          <button type="button" class="import-option" onClick={() => props.onChoose(o.kind)}>
            <o.icon />
            <span>
              <strong>{o.title}</strong>
              <span>{o.hint}</span>
            </span>
          </button>
        )}</For>
      </div>
    </Modal>
  );
}

export type ImportReport = { added: number; replaced: number; skipped: { name: string; reason: string }[] };

const plural = (n: number) => (n === 1 ? '' : 's');

export function ImportReportDialog(props: { report: ImportReport; onClose: () => void }) {
  const r = () => props.report;
  return (
    <Modal
      title="Import finished"
      description={`Added ${r().added} file${plural(r().added)}${r().replaced ? `, replaced ${r().replaced}` : ''}. ${r().skipped.length} skipped:`}
      onClose={props.onClose} footer={<Button size="sm" onClick={props.onClose}>Done</Button>}
    >
      <ul class="settings-list import-skipped">
        <For each={r().skipped.slice(0, 12)}>{s => (
          <li><code class="truncate">{s.name}</code><span>{s.reason}</span></li>
        )}</For>
      </ul>
      <Show when={r().skipped.length > 12}>
        <p class="settings-note">and {r().skipped.length - 12} more.</p>
      </Show>
    </Modal>
  );
}
