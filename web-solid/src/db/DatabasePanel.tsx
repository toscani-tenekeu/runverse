// The Databases view: the workspace's database engines, their connection details, and a workbench for each.
import { createAsync, revalidate } from '@solidjs/router';
import { DatabaseIcon, FileCode2Icon, MoreHorizontalIcon, PlayIcon, PlusIcon, RotateCcwIcon, SquareIcon, Trash2Icon, XIcon } from 'lucide-solid';
import { createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from 'solid-js';
import { Button, CopyButton, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tooltip, toast } from '@/components/ui';
import { dbApi, type EngineId, type EngineState, type Overview } from './api';
import { overviewQuery, settle } from './queries';
import { busy, ConfirmTyped, DbModal, ENGINE_BLURB, ENGINE_NAMES, EngineLogo, IconButton, iconButtonClass, Spinner, StatusBadge } from './ui';
import { ConnectionView } from './ConnectionView';
import { SqlWorkbench } from './SqlWorkbench';
import { MongoWorkbench } from './MongoWorkbench';
import { RedisWorkbench } from './RedisWorkbench';

export interface DatabasePanelProps {
  workspaceId: string;
  /** The workspace's framework (laravel, django…): adds its shortcuts. */
  framework?: string;
  onClose: () => void;
  /** Put the .env snippet into the workspace's .env (else the API writes /workspace/.env). */
  onInsertEnv?: (snippet: string) => void;
  /** Run a command in the workspace terminal (Laravel shortcuts). */
  onRunInTerminal?: (command: string) => void;
}

const ORDER: EngineId[] = ['mariadb', 'postgres', 'mongo', 'redis', 'sqlite'];

export function DatabasePanel(props: DatabasePanelProps) {
  const api = () => dbApi(props.workspaceId);
  const overview = createAsync(() => settle(overviewQuery(props.workspaceId)));
  const data = () => overview()?.value;
  const engines = () => data()?.engines ?? [];
  const [selected, setSelected] = createSignal<EngineId | null>(null);
  const [envOpen, setEnvOpen] = createSignal(false);
  const [removing, setRemoving] = createSignal<EngineState | null>(null);
  const [adding, setAdding] = createSignal<EngineId | null>(null);
  const [acting, setActing] = createSignal(false);
  const current = createMemo(() => engines().find(e => e.engine === selected()) ?? engines()[0]);
  const missing = () => ORDER.filter(e => !engines().some(x => x.engine === e));
  const isLaravel = () => props.framework === 'laravel';
  const refresh = () => revalidate(overviewQuery.keyFor(props.workspaceId));

  // Poll: quickly while an engine is starting or stopping, slowly otherwise.
  let timer: number | undefined;
  const tick = () => {
    timer = window.setTimeout(() => { void refresh(); tick(); }, engines().some(e => busy(e.status)) ? 1500 : 10_000);
  };
  onMount(() => {
    tick();
    // Opening the panel starts the databases of a workspace that was idle.
    api().startAll().then(() => refresh()).catch(() => {});
  });
  onCleanup(() => clearTimeout(timer));

  const add = async (e: EngineId) => {
    setAdding(e);
    try {
      await api().add(e);
      setSelected(e);
      toast.success(`${ENGINE_NAMES[e]} added${e === 'sqlite' ? '' : ': starting'}`);
      void refresh();
    } catch (err) { toast.error((err as Error).message); } finally { setAdding(null); }
  };
  const action = async (e: EngineId, a: 'start' | 'stop' | 'restart') => {
    setActing(true);
    try { await api().action(e, a); void refresh(); } catch (err) { toast.error((err as Error).message); } finally { setActing(false); }
  };
  const insertEnv = async () => {
    const d = data();
    if (!d) return;
    try {
      if (props.onInsertEnv) props.onInsertEnv(d.dotenv);
      else await api().applyEnv('.env');
      toast.success('Connection settings are in .env');
      setEnvOpen(false);
    } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <div class="db-panel" aria-label="Databases">
      <aside class="db-rail">
        <div class="db-rail-head">
          <span class="lp-label db-grow">Databases</span>
          <Menu>
            <Tooltip content="Add a database">
              <MenuTrigger class={iconButtonClass()} aria-label="Add a database" disabled={!missing().length || !!adding()}>
                <Show when={adding()} fallback={<PlusIcon />}><Spinner /></Show>
              </MenuTrigger>
            </Tooltip>
            <MenuContent class="db-add-menu">
              <MenuLabel>One of each per workspace</MenuLabel>
              <For each={missing()} fallback={<MenuItem disabled>Every engine is already here</MenuItem>}>
                {e => (
                  <MenuItem onSelect={() => void add(e)} class="db-add-item">
                    <EngineLogo engine={e} size="sm" />
                    <span class="db-add-text"><span class="db-add-name">{ENGINE_NAMES[e]}</span><span class="helper">{ENGINE_BLURB[e]}</span></span>
                  </MenuItem>
                )}
              </For>
            </MenuContent>
          </Menu>
          <IconButton label="Close databases" onClick={() => props.onClose()}><XIcon /></IconButton>
        </div>
        <nav class="db-rail-list" aria-label="Connections">
          <Show when={!overview()}><p class="db-loading db-pad-sm"><Spinner />Loading…</p></Show>
          <For each={engines()}>
            {e => (
              <button type="button" onClick={() => setSelected(e.engine)} aria-current={current()?.engine === e.engine}
                class="db-engine" classList={{ 'is-active': current()?.engine === e.engine }}>
                <EngineLogo engine={e.engine} />
                <span class="db-engine-text">
                  <span class="db-engine-name truncate">{e.name}</span>
                  <StatusBadge status={e.status} />
                </span>
              </button>
            )}
          </For>
          <Show when={overview() && !engines().length}>
            <p class="db-hint db-pad-sm">No database yet. Add one to get a ready-to-use server inside this workspace.</p>
          </Show>
        </nav>
        <div class="db-rail-foot">
          <Button variant="outline" size="sm" class="db-env-button" disabled={!engines().length} onClick={() => setEnvOpen(true)}>
            <FileCode2Icon />Connection settings for .env
          </Button>
        </div>
      </aside>

      <main class="db-main">
        <Show when={overview()?.error}>{err => <p class="db-error db-pad">{err().message}</p>}</Show>
        <Show when={data() && !data()!.docker}>
          <p class="db-docker-warning">Docker is not reachable from the API, so database servers can't start. SQLite still works.</p>
        </Show>
        <Show when={!current() && overview()}>
          <Welcome missing={missing()} pending={adding()} onAdd={e => void add(e)} />
        </Show>
        <Show when={current()}>
          {cur => (
            <>
              <header class="db-header">
                <EngineLogo engine={cur().engine} />
                <div class="db-header-text">
                  <h2 class="db-title truncate">{cur().name}</h2>
                  <span class="db-hint truncate">{cur().engine === 'sqlite' ? cur().info.database : `${cur().info.host}:${cur().info.port} on the workspace network`}</span>
                </div>
                <StatusBadge status={cur().status} class="db-header-status" />
                <span class="db-spacer" />
                <Show when={cur().engine !== 'sqlite' && (cur().status === 'stopped' || cur().status === 'error')}>
                  <Button size="sm" onClick={() => void action(cur().engine, 'start')} disabled={acting()}><PlayIcon />Start</Button>
                </Show>
                <Menu placement="bottom-end">
                  <Tooltip content="More actions"><MenuTrigger class={iconButtonClass()} aria-label="More actions"><MoreHorizontalIcon /></MenuTrigger></Tooltip>
                  <MenuContent class="db-menu-wide">
                    <Show when={cur().engine !== 'sqlite'}>
                      <MenuItem disabled={cur().status !== 'stopped' && cur().status !== 'error'} onSelect={() => void action(cur().engine, 'start')}><PlayIcon />Start</MenuItem>
                      <MenuItem disabled={cur().status !== 'running'} onSelect={() => void action(cur().engine, 'restart')}><RotateCcwIcon />Restart</MenuItem>
                      <MenuItem disabled={cur().status !== 'running'} onSelect={() => void action(cur().engine, 'stop')}><SquareIcon />Stop</MenuItem>
                      <MenuSeparator />
                    </Show>
                    <MenuItem danger onSelect={() => setRemoving(cur())}><Trash2Icon />Remove {cur().name}…</MenuItem>
                  </MenuContent>
                </Menu>
              </header>
              <div class="db-fill">
                <Show
                  when={cur().status === 'running' && cur().engine}
                  keyed
                  fallback={<ConnectionView state={cur()} workspaceId={props.workspaceId} onStart={() => void action(cur().engine, 'start')} onShowEnv={() => setEnvOpen(true)} />}
                >
                  {engine => (
                    <Switch>
                      <Match when={engine === 'mongo'}>
                        <MongoWorkbench state={cur()} workspaceId={props.workspaceId} isLaravel={isLaravel()} onRunInTerminal={props.onRunInTerminal} onShowEnv={() => setEnvOpen(true)} />
                      </Match>
                      <Match when={engine === 'redis'}>
                        <RedisWorkbench state={cur()} workspaceId={props.workspaceId} isLaravel={isLaravel()} onRunInTerminal={props.onRunInTerminal} onShowEnv={() => setEnvOpen(true)} />
                      </Match>
                      <Match when={engine === 'mariadb' || engine === 'postgres' || engine === 'sqlite' ? engine : null}>
                        {sql => (
                          <SqlWorkbench engine={sql()} state={cur()} workspaceId={props.workspaceId} isLaravel={isLaravel()} onRunInTerminal={props.onRunInTerminal} onShowEnv={() => setEnvOpen(true)} />
                        )}
                      </Match>
                    </Switch>
                  )}
                </Show>
              </div>
            </>
          )}
        </Show>
      </main>

      <Show when={envOpen() && data()}>
        {d => <EnvDialog overview={d()} onClose={() => setEnvOpen(false)} onInsert={() => void insertEnv()} />}
      </Show>
      <Show when={removing()}>
        {r => (
          <ConfirmTyped
            title={`Remove ${r().name}?`}
            message={r().engine === 'sqlite'
              ? `This deletes ${r().info.database} with all its tables. It can't be undone.`
              : `This deletes the ${r().name} server of this workspace and every database in it. It can't be undone.`}
            word={r().engine} action={`Remove ${r().name}`}
            onConfirm={async () => { const x = r(); await api().remove(x.engine); toast.success(`${x.name} removed`); setSelected(null); await refresh(); }}
            onClose={() => setRemoving(null)}
          />
        )}
      </Show>
    </div>
  );
}

function Welcome(props: { missing: EngineId[]; pending: EngineId | null; onAdd: (e: EngineId) => void }) {
  return (
    <div class="db-welcome">
      <div class="db-welcome-intro">
        <DatabaseIcon class="db-welcome-icon" />
        <h2 class="db-welcome-title">Databases for this workspace</h2>
        <p class="db-welcome-text">
          Each one runs next to your code, reachable by its name (<code>mariadb</code>, <code>postgres</code>, <code>mongo</code>, <code>redis</code>)
          with a generated password. Nothing is exposed to the internet. Browse and edit data here, run queries, and fill tables with realistic test data.
        </p>
      </div>
      <div class="db-welcome-grid">
        <For each={props.missing}>
          {e => (
            <div class="db-welcome-card">
              <EngineLogo engine={e} size="lg" />
              <div class="db-welcome-card-text">
                <span class="db-welcome-name">{ENGINE_NAMES[e]}</span>
                <span class="muted db-xs">{ENGINE_BLURB[e]}</span>
                <Button size="sm" variant="outline" class="db-fit" disabled={!!props.pending} onClick={() => props.onAdd(e)}>
                  <Show when={props.pending === e} fallback={<PlusIcon />}><Spinner /></Show>Add {ENGINE_NAMES[e]}
                </Button>
              </div>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

function EnvDialog(props: { overview: Overview; onClose: () => void; onInsert: () => void }) {
  return (
    <DbModal
      title="Connection settings" wide onClose={props.onClose}
      description="Laravel reads DB_*, Django and Prisma DATABASE_URL, Node apps MONGO_URL and REDIS_URL. Inserting replaces these keys in .env and keeps everything else."
      footer={<>
        <CopyButton text={props.overview.dotenv} />
        <Button size="sm" onClick={() => props.onInsert()}><FileCode2Icon />Insert into .env</Button>
      </>}
    >
      <pre class="db-code is-env">{props.overview.dotenv}</pre>
      <p class="db-hint">The workspace shell also loads these as environment variables from <code>/workspace/.runverse/env.sh</code>.</p>
    </DbModal>
  );
}
