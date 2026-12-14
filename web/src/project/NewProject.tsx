import { useNavigate } from '@solidjs/router';
import { createSignal, For, Show } from 'solid-js';
import { LoaderCircleIcon } from 'lucide-solid';
import { toast } from '@/components/ui';
import type { Expiry } from '../api';
import { rememberLink } from '../links';
import { LangIcon } from '../workbench/FileIcon';
import { createWorkspace, type Template } from './api';
import './project.css';

const KEEP: { id: Expiry; label: string }[] = [
  { id: '1d', label: '1 day' }, { id: '7d', label: '7 days' }, { id: '15d', label: '15 days' }, { id: '30d', label: '30 days' },
];

/** The Projects block of the start page: a real project (Laravel, Vite, Django…) with a shell and a live dev server.
 *  StartPage shows the block only when projects are on and there are templates. */
export function NewProject(props: { templates: Template[]; idleMinutes: number }) {
  const navigate = useNavigate();
  const [keep, setKeep] = createSignal<Expiry>('7d');
  const [creating, setCreating] = createSignal<string | null>(null);

  const create = async (template: string, name: string) => {
    if (creating()) return;
    setCreating(template);
    try {
      const r = await createWorkspace(template, keep());
      rememberLink({ id: r.id, language: name, expiresAt: r.expiresAt, token: r.deleteToken, workspace: true });
      navigate(`/s/${r.id}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'The project could not be created.');
      setCreating(null);
    }
  };

  return (
    <div class="new-project">
      <p class="project-keep">
        <label for="keep-project">Keep the project for</label>
        <select
          id="keep-project" class="field field-sm keep-select" value={keep()}
          onChange={e => setKeep(e.currentTarget.value as Expiry)}
        >
          <For each={KEEP}>{k => <option value={k.id}>{k.label}</option>}</For>
        </select>
        <span class="muted">It sleeps after {props.idleMinutes} idle minutes, and its files stay.</span>
      </p>
      <ul class="template-grid">
        <For each={props.templates}>{t => (
          <li>
            <button type="button" class="template-card" disabled={!!creating()} onClick={() => create(t.id, t.name)}>
              <LangIcon id={t.id} class="template-icon" />
              <strong class="template-name">
                {t.name}
                <Show when={creating() === t.id}><LoaderCircleIcon class="spin" /></Show>
              </strong>
              <span class="template-description truncate" title={t.description}>
                {creating() === t.id ? 'Creating…' : t.description}
              </span>
            </button>
          </li>
        )}</For>
      </ul>
    </div>
  );
}
