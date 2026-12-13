import { A, createAsync, revalidate } from '@solidjs/router';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { CalendarPlusIcon, CopyIcon, FolderInputIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from 'lucide-solid';
import { Button, buttonClass, toast, Tooltip } from '@/components/ui';
import { formatDate } from '@/lib/format';
import { cx } from '@/lib/utils';
import { createDialog } from '../Dialog';
import { forgetLink, linkUrl, sharedLinks, updateLink, type SharedLink } from '../links';
import { LangIcon } from '../workbench/FileIcon';
import { ApiError, deleteWorkspace, type WorkspaceInfo } from './api';
import { ExtendDialog, ImportProjectDialog, RecoveryKeyDialog, ago, timeLeft } from './ProjectDialogs';
import { templatesQuery, workspaceQuery } from './queries';
import './project.css';

/** "My projects" on the start page: the project workspaces this browser owns (from rv-links), with live state. */
export function MyProjects() {
  const templates = createAsync(() => templatesQuery().catch(() => null));
  return <Show when={templates()?.enabled}><ProjectList /></Show>;
}

type Summary = { info?: WorkspaceInfo; error?: unknown };

function ProjectList() {
  // Ids, newest opened first: rows are keyed by id, so a changed link (opened, extended) keeps its row.
  const ids = createMemo(
    () => sharedLinks().filter(l => l.workspace).sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0)).map(l => l.id),
    [], { equals: (a, b) => a.join() === b.join() },
  );
  const dialog = createDialog();
  const [importing, setImporting] = createSignal(false);
  const [extending, setExtending] = createSignal<{ link: SharedLink; info: WorkspaceInfo } | null>(null);
  const [keyFor, setKeyFor] = createSignal<SharedLink | null>(null);
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 60_000);
  onCleanup(() => clearInterval(timer));

  // Opened from the palette (/editor#projects) or "Import a project" (#import).
  onMount(() => {
    if (location.hash === '#import') setImporting(true);
    if (location.hash === '#projects' || location.hash === '#import') document.getElementById('my-projects')?.scrollIntoView();
  });

  const remove = async (l: SharedLink, gone: boolean) => {
    if (gone) { forgetLink(l.id); return; }
    const ok = await dialog.confirm({
      title: `Delete this ${l.language} project?`,
      message: 'Its files, terminals and link are deleted for good. Download a .zip from the project first if you want to keep them.',
      confirmLabel: 'Delete project', danger: true,
    });
    if (!ok) return;
    try { await deleteWorkspace(l.id); forgetLink(l.id); toast('Project deleted.'); } catch (e) {
      if (e instanceof ApiError && e.status === 404) forgetLink(l.id); else toast(e instanceof Error ? e.message : 'Could not delete it.');
    }
  };
  const copy = (id: string) => navigator.clipboard?.writeText(linkUrl(id)).then(() => toast('Link copied')).catch(() => {});

  return (
    <section id="my-projects" class="my-projects" aria-labelledby="start-my-projects">
      <h2 class="project-heading">
        <span id="start-my-projects" class="project-heading-title">My projects</span>
        <span class="muted">Projects this browser can edit.</span>
        <span class="project-spacer" />
        <Button variant="ghost" size="xs" onClick={() => setImporting(true)}><FolderInputIcon />Import a project</Button>
      </h2>
      <Show
        when={ids().length}
        fallback={
          <div class="projects-empty">
            <p class="projects-empty-title">No projects yet</p>
            <p class="muted">A project is a real app (Laravel, React, Django…) with a terminal and a live preview. Projects you create here are listed so you can come back to them.</p>
            <Button size="xs" onClick={() => document.getElementById('start-projects')?.scrollIntoView({ behavior: 'smooth' })}><PlusIcon />New project</Button>
          </div>
        }
      >
        <ul class="project-list" aria-label="My projects">
          <For each={ids()}>{id => (
            <ProjectRow
              id={id} now={now()}
              onExtend={(link, info) => setExtending({ link, info })}
              onCopy={() => copy(id)}
              onKey={setKeyFor}
              onRemove={remove}
            />
          )}</For>
        </ul>
      </Show>
      <Show when={importing()}>
        <ImportProjectDialog onClose={() => { setImporting(false); if (location.hash) history.replaceState(null, '', location.pathname); }} />
      </Show>
      <Show when={extending()}>{x => (
        <ExtendDialog
          id={x().link.id} expiresAt={x().info.expiresAt} maxDays={x().info.maxDays}
          onClose={() => setExtending(null)}
          onExtended={() => void revalidate(workspaceQuery.keyFor(x().link.id))}
        />
      )}</Show>
      <Show when={keyFor()}>{l => <RecoveryKeyDialog id={l().id} token={l().token} name={l().language} onClose={() => setKeyFor(null)} />}</Show>
      {dialog.view}
    </section>
  );
}

function ProjectRow(props: {
  id: string; now: number;
  onExtend: (link: SharedLink, info: WorkspaceInfo) => void;
  onCopy: () => void;
  onKey: (link: SharedLink) => void;
  onRemove: (link: SharedLink, gone: boolean) => void;
}) {
  const link = createMemo(() => sharedLinks().find(l => l.id === props.id));
  // Errors stay in the row (a deleted project shows "Gone"), they don't reach the page's error boundary.
  const summary = createAsync<Summary>(() => workspaceQuery(props.id).then(info => ({ info }), error => ({ error })));
  const info = () => summary()?.info;
  const gone = () => summary()?.error instanceof ApiError && (summary()!.error as ApiError).status === 404;
  const expiresAt = () => info()?.expiresAt ?? link()?.expiresAt ?? 0;
  const name = () => info()?.template.name ?? link()?.language ?? '';
  const dot = () => (gone() ? 'bad' : info()?.running ? 'ok' : '');
  const word = () => (gone() ? 'Gone' : !summary() ? 'Checking…' : summary()!.error ? 'Unknown' : info()!.running ? 'Running' : 'Stopped');

  // Keep rv-links in step when the expiry changed elsewhere (extended from another browser).
  createEffect(() => {
    const i = info();
    if (i && link() && i.expiresAt !== link()!.expiresAt) updateLink(props.id, { expiresAt: i.expiresAt });
  });

  return (
    <Show when={link()}>{l => (
      <li class="project-row" data-testid="my-project">
        <LangIcon id={info()?.template.id ?? l().language.toLowerCase()} class="project-row-icon" />
        <div class="project-row-main">
          <span class="project-row-title">
            <Show when={!gone()} fallback={<span class="project-row-name truncate">{name()}</span>}>
              <A href={`/s/${props.id}`} class="project-row-name is-link truncate">{name()}</A>
            </Show>
            <span class="project-row-id">{props.id}</span>
          </span>
          <span class="project-row-meta">
            <span class="project-row-state"><span class={cx('lp-dot', dot())} />{word()}</span>
            <Show when={!gone()}><span title={`Link works until ${formatDate(expiresAt())}`}>{timeLeft(expiresAt(), props.now)}</span></Show>
            <span>Opened {ago(l().openedAt, props.now).toLowerCase()}</span>
          </span>
        </div>
        <div class="project-row-actions">
          <Show
            when={!gone()}
            fallback={<Button variant="outline" size="xs" onClick={() => props.onRemove(l(), true)}>Remove from list</Button>}
          >
            <RowAction label="Keep it longer" disabled={!info()} onClick={() => { const i = info(); if (i) props.onExtend(l(), i); }}><CalendarPlusIcon /></RowAction>
            <RowAction label="Copy the link" onClick={props.onCopy}><CopyIcon /></RowAction>
            <RowAction label="Recovery key" onClick={() => props.onKey(l())}><KeyRoundIcon /></RowAction>
            <RowAction label="Delete the project" danger onClick={() => props.onRemove(l(), false)}><Trash2Icon /></RowAction>
            <A href={`/s/${props.id}`} class={buttonClass('primary', 'xs', 'project-open')}>Open</A>
          </Show>
        </div>
      </li>
    )}</Show>
  );
}

function RowAction(props: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: JSX.Element }) {
  return (
    <Tooltip content={props.label} side="bottom">
      <Button
        variant="ghost" size="icon-sm" class={props.danger ? 'danger-text' : undefined}
        aria-label={props.label} disabled={props.disabled} onClick={() => props.onClick()}
      >{props.children}</Button>
    </Tooltip>
  );
}
