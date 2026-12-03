import { useEffect, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CalendarPlus, Copy, FolderInput, KeyRound, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useDialog } from '../Dialog';
import { forgetLink, linkUrl, updateLink, useSharedLinks, type SharedLink } from '../links';
import { formatDate } from '../Settings';
import { LangIcon } from '../workbench/FileIcon';
import { ApiError, deleteWorkspace, getTemplates, getWorkspaceInfo, type WorkspaceInfo } from './api';
import { ExtendDialog, ImportProjectDialog, RecoveryKeyDialog, ago, timeLeft } from './ProjectDialogs';

/** "My projects" on the start page: the project workspaces this browser owns (from rv-links), with live state. */
export function MyProjects() {
  const templates = useQuery({ queryKey: ['workspace-templates'], queryFn: getTemplates, staleTime: 60_000 });
  if (!templates.data?.enabled) return null;
  return <ProjectList />;
}

function ProjectList() {
  const links = useSharedLinks().filter(l => l.workspace).sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0));
  const qc = useQueryClient();
  const dialog = useDialog();
  const [importing, setImporting] = useState(false);
  const [extending, setExtending] = useState<{ link: SharedLink; info: WorkspaceInfo } | null>(null);
  const [keyFor, setKeyFor] = useState<SharedLink | null>(null);
  const [, setNow] = useState(0);
  useEffect(() => { const t = setInterval(() => setNow(n => n + 1), 60_000); return () => clearInterval(t); }, []);
  // Opened from the palette (/editor#projects) or "Import a project" (#import).
  useEffect(() => {
    if (location.hash === '#import') setImporting(true);
    if (location.hash === '#projects' || location.hash === '#import') document.getElementById('my-projects')?.scrollIntoView();
  }, []);

  const infos = useQueries({
    queries: links.map(l => ({
      queryKey: ['workspace-summary', l.id], queryFn: () => getWorkspaceInfo(l.id), staleTime: 15_000, retry: false,
    })),
  });

  // Keep rv-links in step when the expiry changed elsewhere (extended from another browser).
  const expiries = infos.map(q => q.data?.expiresAt ?? 0).join();
  useEffect(() => {
    infos.forEach((q, i) => { if (q.data && links[i] && q.data.expiresAt !== links[i].expiresAt) updateLink(links[i].id, { expiresAt: q.data.expiresAt }); });
  }, [expiries]); // eslint-disable-line react-hooks/exhaustive-deps

  const remove = async (l: SharedLink, gone: boolean) => {
    if (gone) { forgetLink(l.id); return; }
    const ok = await dialog.confirm({
      title: `Delete this ${l.language} project?`, message: 'Its files, terminals and link are deleted for good. Download a .zip from the project first if you want to keep them.',
      confirmLabel: 'Delete project', danger: true,
    });
    if (!ok) return;
    try { await deleteWorkspace(l.id); forgetLink(l.id); toast('Project deleted.'); } catch (e) {
      if (e instanceof ApiError && e.status === 404) forgetLink(l.id); else toast(e instanceof Error ? e.message : 'Could not delete it.');
    }
  };
  const copy = (id: string) => navigator.clipboard?.writeText(linkUrl(id)).then(() => toast('Link copied')).catch(() => {});

  return (
    <section id="my-projects" className="grid scroll-mt-6 gap-3" aria-labelledby="start-my-projects">
      <h2 className="flex flex-wrap items-center gap-2">
        <span id="start-my-projects" className="text-[11px] font-semibold tracking-wider uppercase">My projects</span>
        <span className="text-muted-foreground text-xs">Projects this browser can edit.</span>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setImporting(true)}><FolderInput />Import a project</Button>
      </h2>
      {links.length === 0 ? (
        <div className="bg-background grid justify-items-start gap-2 rounded-md border px-4 py-4">
          <p className="text-[13px] font-medium">No projects yet</p>
          <p className="text-muted-foreground text-xs">A project is a real app (Laravel, React, Django…) with a terminal and a live preview. Projects you create here are listed so you can come back to them.</p>
          <Button size="sm" className="mt-1 h-7 text-xs" onClick={() => document.getElementById('start-projects')?.scrollIntoView({ behavior: 'smooth' })}><Plus />New project</Button>
        </div>
      ) : (
        <ul className="bg-background divide-y rounded-md border" aria-label="My projects">
          {links.map((l, i) => {
            const q = infos[i];
            const info = q.data;
            const gone = q.error instanceof ApiError && q.error.status === 404;
            const expiresAt = info?.expiresAt ?? l.expiresAt;
            const dot = gone ? 'bad' : !info ? '' : info.running ? 'ok' : '';
            const word = gone ? 'Gone' : q.isPending ? 'Checking…' : q.error ? 'Unknown' : info!.running ? 'Running' : 'Stopped';
            return (
              <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5" data-testid="my-project">
                <LangIcon id={info?.template.id ?? l.language.toLowerCase()} className="size-6 shrink-0" />
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex min-w-0 items-baseline gap-2">
                    {gone
                      ? <span className="truncate text-[13px] font-medium">{info?.template.name ?? l.language}</span>
                      : <Link to="/s/$id" params={{ id: l.id }} className="hover:text-brand truncate text-[13px] font-medium">{info?.template.name ?? l.language}</Link>}
                    <span className="text-helper font-mono text-xs">{l.id}</span>
                  </span>
                  <span className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                    <span className="inline-flex items-center gap-1.5"><span className={`lp-dot ${dot}`} />{word}</span>
                    {!gone && <span title={`Link works until ${formatDate(expiresAt)}`}>{timeLeft(expiresAt)}</span>}
                    <span>Opened {ago(l.openedAt).toLowerCase()}</span>
                  </span>
                </div>
                <div className="flex items-center gap-0.5">
                  {gone ? (
                    <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => remove(l, true)}>Remove from list</Button>
                  ) : (
                    <>
                      <Action label="Keep it longer" disabled={!info} onClick={() => info && setExtending({ link: l, info })}><CalendarPlus /></Action>
                      <Action label="Copy the link" onClick={() => copy(l.id)}><Copy /></Action>
                      <Action label="Recovery key" onClick={() => setKeyFor(l)}><KeyRound /></Action>
                      <Action label="Delete the project" onClick={() => remove(l, false)} danger><Trash2 /></Action>
                      <Button asChild size="sm" className="ml-1 h-7 px-3 text-xs"><Link to="/s/$id" params={{ id: l.id }}>Open</Link></Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {importing && <ImportProjectDialog onClose={() => { setImporting(false); if (location.hash) history.replaceState(null, '', location.pathname); }} />}
      {extending && (
        <ExtendDialog
          id={extending.link.id} expiresAt={extending.info.expiresAt} maxDays={extending.info.maxDays}
          onClose={() => setExtending(null)}
          onExtended={at => qc.setQueryData<WorkspaceInfo>(['workspace-summary', extending.link.id], d => (d ? { ...d, expiresAt: at } : d))}
        />
      )}
      {keyFor && <RecoveryKeyDialog id={keyFor.id} token={keyFor.token} name={keyFor.language} onClose={() => setKeyFor(null)} />}
      {dialog.element}
    </section>
  );
}

function Action({ label, onClick, disabled, danger, children }: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" className={danger ? 'text-destructive' : undefined} aria-label={label} disabled={disabled} onClick={onClick}>{children}</Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="text-xs">{label}</TooltipContent>
    </Tooltip>
  );
}
