import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { Expiry } from '../api';
import { rememberLink } from '../links';
import { createWorkspace, getTemplates } from './api';
import { LangIcon } from '../workbench/FileIcon';

const KEEP: { id: Expiry; label: string }[] = [
  { id: '1d', label: '1 day' }, { id: '7d', label: '7 days' }, { id: '15d', label: '15 days' }, { id: '30d', label: '30 days' },
];

/** "New project" on the start page: a real project (Laravel, Vite, Django…) with a shell and a live dev server. */
export function NewProject() {
  const navigate = useNavigate();
  const { data } = useQuery({ queryKey: ['workspace-templates'], queryFn: getTemplates, staleTime: 60_000 });
  const [keep, setKeep] = useState<Expiry>('7d');
  const [creating, setCreating] = useState<string | null>(null);
  if (!data?.enabled || !data.templates.length) return null;

  const create = async (template: string, name: string) => {
    if (creating) return;
    setCreating(template);
    try {
      const r = await createWorkspace(template, keep);
      rememberLink({ id: r.id, language: name, expiresAt: r.expiresAt, token: r.deleteToken, workspace: true });
      navigate({ to: '/s/$id', params: { id: r.id } });
    } catch (e) {
      toast(e instanceof Error ? e.message : 'The project could not be created.');
      setCreating(null);
    }
  };

  return (
    <section className="grid gap-3" aria-labelledby="start-projects">
      <h2 id="start-projects" className="flex flex-wrap items-baseline gap-2">
        <span className="text-[11px] font-semibold tracking-wider uppercase">New project</span>
        <span className="text-muted-foreground text-xs">A real project with a terminal and a live dev server. Kept for</span>
        <select aria-label="Keep the project for" value={keep} onChange={e => setKeep(e.target.value as Expiry)} className="bg-background h-6 rounded-md border px-1 text-xs">
          {KEEP.map(k => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
        <span className="text-muted-foreground text-xs">(it sleeps after {data.idleMinutes} idle minutes, files stay).</span>
      </h2>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2">
        {data.templates.map(t => (
          <li key={t.id}>
            <button
              type="button" disabled={!!creating} onClick={() => create(t.id, t.name)}
              className="bg-background hover:border-primary/60 hover:bg-accent/40 grid w-full grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2.5 gap-y-0.5 rounded-md border px-3 py-2.5 text-left transition-colors disabled:opacity-60"
            >
              <LangIcon id={t.id} className="row-span-2 size-6" />
              <strong className="flex items-center gap-1.5 text-[13px] font-medium">{t.name}{creating === t.id && <Loader2 className="size-3.5 animate-spin" />}</strong>
              <span className="text-muted-foreground truncate text-xs" title={t.description}>{creating === t.id ? 'Creating…' : t.description}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
