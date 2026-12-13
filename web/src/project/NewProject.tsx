import { createAsync, useNavigate } from '@solidjs/router';
import { createSignal, For, Show } from 'solid-js';
import { LoaderCircleIcon } from 'lucide-solid';
import { toast } from '@/components/ui';
import type { Expiry } from '../api';
import { rememberLink } from '../links';
import { LangIcon } from '../workbench/FileIcon';
import { createWorkspace } from './api';
import { templatesQuery } from './queries';
import './project.css';

const KEEP: { id: Expiry; label: string }[] = [
  { id: '1d', label: '1 day' }, { id: '7d', label: '7 days' }, { id: '15d', label: '15 days' }, { id: '30d', label: '30 days' },
];

/** "New project" on the start page: a real project (Laravel, Vite, Django…) with a shell and a live dev server. */
export function NewProject() {
  const navigate = useNavigate();
  // Projects off, or the server can't say: the section is simply not shown.
  const data = createAsync(() => templatesQuery().catch(() => null));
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
    <Show when={data()?.enabled && data()!.templates.length ? data() : undefined}>{d => (
      <section class="new-project" aria-labelledby="start-projects">
        <h2 id="start-projects" class="project-heading">
          <span class="project-heading-title">New project</span>
          <span class="muted">A real project with a terminal and a live dev server. Kept for</span>
          <select
            aria-label="Keep the project for" class="field field-sm keep-select" value={keep()}
            onChange={e => setKeep(e.currentTarget.value as Expiry)}
          >
            <For each={KEEP}>{k => <option value={k.id}>{k.label}</option>}</For>
          </select>
          <span class="muted">(it sleeps after {d().idleMinutes} idle minutes, files stay).</span>
        </h2>
        <ul class="template-grid">
          <For each={d().templates}>{t => (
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
      </section>
    )}</Show>
  );
}
