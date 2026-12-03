// The Databases view: the workspace's database engines, their connection details, and a workbench for each.
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Database, FileCode2, Loader2, MoreHorizontal, Play, Plus, RotateCcw, Square, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { dbApi, type EngineId, type EngineState, type Overview } from './api';
import { busy, ConfirmTyped, ENGINE_BLURB, ENGINE_NAMES, EngineLogo, IconButton, Modal, StatusBadge } from './ui';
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

export function DatabasePanel({ workspaceId, framework, onClose, onInsertEnv, onRunInTerminal }: DatabasePanelProps) {
  const api = useMemo(() => dbApi(workspaceId), [workspaceId]);
  const qc = useQueryClient();
  const key = ['db', workspaceId];
  const overview = useQuery({
    queryKey: key, queryFn: api.overview,
    refetchInterval: q => ((q.state.data as Overview | undefined)?.engines.some(e => busy(e.status)) ? 1500 : 10_000),
  });
  const engines = overview.data?.engines ?? [];
  const [selected, setSelected] = useState<EngineId | null>(null);
  const [envOpen, setEnvOpen] = useState(false);
  const [removing, setRemoving] = useState<EngineState | null>(null);
  const current = engines.find(e => e.engine === selected) ?? engines[0];

  // Opening the panel starts the databases of a workspace that was idle.
  useEffect(() => { api.startAll().then(() => qc.invalidateQueries({ queryKey: key })).catch(() => {}); }, [api]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const add = useMutation({
    mutationFn: (e: EngineId) => api.add(e),
    onSuccess: (_d, e) => { setSelected(e); toast.success(`${ENGINE_NAMES[e]} added${e === 'sqlite' ? '' : ': starting'}`); refresh(); },
    onError: e => toast.error(e.message),
  });
  const action = useMutation({
    mutationFn: ({ e, a }: { e: EngineId; a: 'start' | 'stop' | 'restart' }) => api.action(e, a),
    onSuccess: refresh,
    onError: e => toast.error(e.message),
  });

  const missing = ORDER.filter(e => !engines.some(x => x.engine === e));
  const isLaravel = framework === 'laravel';

  const addMenu = (trigger: React.ReactNode) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="text-helper text-xs font-normal">One of each per workspace</DropdownMenuLabel>
        {missing.map(e => (
          <DropdownMenuItem key={e} onSelect={() => add.mutate(e)} className="items-start gap-2.5 py-2">
            <EngineLogo engine={e} className="size-7" />
            <span className="grid gap-0.5"><span className="text-[13px] font-medium">{ENGINE_NAMES[e]}</span><span className="text-helper text-xs leading-snug">{ENGINE_BLURB[e]}</span></span>
          </DropdownMenuItem>
        ))}
        {!missing.length && <DropdownMenuItem disabled>Every engine is already here</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="bg-background flex h-full min-h-0" aria-label="Databases">
      <aside className="bg-chrome flex w-64 shrink-0 flex-col border-r">
        <div className="flex h-9 shrink-0 items-center gap-1 pr-1.5 pl-3">
          <span className="lp-label flex-1">Databases</span>
          {addMenu(<span><IconButton label="Add a database" disabled={!missing.length || add.isPending}>{add.isPending ? <Loader2 className="animate-spin" /> : <Plus />}</IconButton></span>)}
          <IconButton label="Close databases" onClick={onClose}><X /></IconButton>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" aria-label="Connections">
          {overview.isLoading && <p className="text-helper flex items-center gap-2 px-2 py-3 text-xs"><Loader2 className="size-3.5 animate-spin" />Loading…</p>}
          {engines.map(e => (
            <button
              key={e.engine} type="button" onClick={() => setSelected(e.engine)} aria-current={current?.engine === e.engine}
              className={cn(
                'mb-1 flex w-full items-center gap-2.5 rounded-(--r-md) border border-transparent px-2 py-2 text-left transition-colors',
                current?.engine === e.engine ? 'bg-background border-border' : 'hover:bg-layer-hover',
              )}
            >
              <EngineLogo engine={e.engine} />
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="truncate text-[13px] font-semibold">{e.name}</span>
                <StatusBadge status={e.status} />
              </span>
            </button>
          ))}
          {!overview.isLoading && !engines.length && <p className="text-helper px-2 py-3 text-xs leading-relaxed">No database yet. Add one to get a ready-to-use server inside this workspace.</p>}
        </nav>
        <div className="grid shrink-0 gap-1.5 border-t p-2">
          <Button variant="outline" size="sm" className="justify-start text-xs" disabled={!engines.length} onClick={() => setEnvOpen(true)}><FileCode2 />Connection settings for .env</Button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {overview.error && <p className="text-destructive p-4 text-xs">{(overview.error as Error).message}</p>}
        {overview.data && !overview.data.docker && (
          <p className="text-warn border-b px-4 py-2 text-xs">Docker is not reachable from the API, so database servers can't start. SQLite still works.</p>
        )}
        {!current && !overview.isLoading && (
          <Welcome missing={missing} pending={add.isPending ? add.variables ?? null : null} onAdd={e => add.mutate(e)} />
        )}
        {current && (
          <>
            <header className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
              <EngineLogo engine={current.engine} />
              <div className="grid min-w-0 gap-0.5">
                <h2 className="truncate text-(length:--fs-md) leading-tight font-semibold">{current.name}</h2>
                <span className="text-helper truncate text-xs">{current.engine === 'sqlite' ? current.info.database : `${current.info.host}:${current.info.port} on the workspace network`}</span>
              </div>
              <StatusBadge status={current.status} className="ml-2" />
              <span className="flex-1" />
              {current.engine !== 'sqlite' && (current.status === 'stopped' || current.status === 'error') && (
                <Button size="sm" onClick={() => action.mutate({ e: current.engine, a: 'start' })} disabled={action.isPending}><Play />Start</Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild><span><IconButton label="More actions"><MoreHorizontal /></IconButton></span></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  {current.engine !== 'sqlite' && <>
                    <DropdownMenuItem disabled={current.status !== 'stopped' && current.status !== 'error'} onSelect={() => action.mutate({ e: current.engine, a: 'start' })}><Play />Start</DropdownMenuItem>
                    <DropdownMenuItem disabled={current.status !== 'running'} onSelect={() => action.mutate({ e: current.engine, a: 'restart' })}><RotateCcw />Restart</DropdownMenuItem>
                    <DropdownMenuItem disabled={current.status !== 'running'} onSelect={() => action.mutate({ e: current.engine, a: 'stop' })}><Square />Stop</DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>}
                  <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(current)}><Trash2 />Remove {current.name}…</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </header>
            <div className="min-h-0 flex-1">
              {current.status === 'running'
                ? <Workbench state={current} workspaceId={workspaceId} isLaravel={isLaravel} onRunInTerminal={onRunInTerminal} onShowEnv={() => setEnvOpen(true)} />
                : <ConnectionView state={current} api={api} onStart={() => action.mutate({ e: current.engine, a: 'start' })} onShowEnv={() => setEnvOpen(true)} />}
            </div>
          </>
        )}
      </main>

      {envOpen && overview.data && (
        <EnvDialog
          overview={overview.data} onClose={() => setEnvOpen(false)}
          onInsert={async () => {
            try {
              if (onInsertEnv) onInsertEnv(overview.data!.dotenv);
              else await api.applyEnv('.env');
              toast.success('Connection settings are in .env');
              setEnvOpen(false);
            } catch (e) { toast.error((e as Error).message); }
          }}
        />
      )}
      {removing && (
        <ConfirmTyped
          title={`Remove ${removing.name}?`}
          message={removing.engine === 'sqlite'
            ? `This deletes ${removing.info.database} with all its tables. It can't be undone.`
            : `This deletes the ${removing.name} server of this workspace and every database in it. It can't be undone.`}
          word={removing.engine} action={`Remove ${removing.name}`}
          onConfirm={async () => { await api.remove(removing.engine); toast.success(`${removing.name} removed`); setSelected(null); await refresh(); }}
          onClose={() => setRemoving(null)}
        />
      )}
    </div>
  );
}

function Welcome({ missing, pending, onAdd }: { missing: EngineId[]; pending: EngineId | null; onAdd: (e: EngineId) => void }) {
  return (
    <div className="mx-auto grid w-full max-w-3xl content-start gap-5 overflow-y-auto p-8">
      <div className="grid gap-1.5">
        <Database className="text-brand size-7" />
        <h2 className="text-(length:--fs-xl) font-semibold">Databases for this workspace</h2>
        <p className="text-muted-foreground max-w-xl text-[13px] leading-relaxed">
          Each one runs next to your code, reachable by its name (<code className="font-mono">mariadb</code>, <code className="font-mono">postgres</code>, <code className="font-mono">mongo</code>, <code className="font-mono">redis</code>)
          with a generated password. Nothing is exposed to the internet. Browse and edit data here, run queries, and fill tables with realistic test data.
        </p>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {missing.map(e => (
          <div key={e} className="bg-layer flex items-start gap-3 rounded-(--r) border p-4">
            <EngineLogo engine={e} className="size-10" />
            <div className="grid min-w-0 flex-1 gap-1">
              <span className="text-[14px] font-semibold">{ENGINE_NAMES[e]}</span>
              <span className="text-muted-foreground text-xs leading-snug">{ENGINE_BLURB[e]}</span>
              <Button size="sm" variant="outline" className="mt-1.5 w-fit" disabled={!!pending} onClick={() => onAdd(e)}>
                {pending === e ? <Loader2 className="animate-spin" /> : <Plus />}Add {ENGINE_NAMES[e]}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Workbench({ state, workspaceId, isLaravel, onRunInTerminal, onShowEnv }: {
  state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const common = { state, workspaceId, isLaravel, onRunInTerminal, onShowEnv };
  if (state.engine === 'mongo') return <MongoWorkbench key={state.engine} {...common} />;
  if (state.engine === 'redis') return <RedisWorkbench key={state.engine} {...common} />;
  return <SqlWorkbench key={state.engine} {...common} engine={state.engine} />;
}

function EnvDialog({ overview, onClose, onInsert }: { overview: Overview; onClose: () => void; onInsert: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal
      title="Connection settings" wide onClose={onClose}
      description="Laravel reads DB_*, Django and Prisma DATABASE_URL, Node apps MONGO_URL and REDIS_URL. Inserting replaces these keys in .env and keeps everything else."
      footer={<>
        <Button variant="ghost" size="sm" onClick={() => navigator.clipboard?.writeText(overview.dotenv).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? 'Copied' : 'Copy'}</Button>
        <Button size="sm" onClick={onInsert}><FileCode2 />Insert into .env</Button>
      </>}
    >
      <pre className="bg-layer max-h-80 overflow-auto rounded-(--r-md) border p-3 font-mono text-[12px] leading-relaxed">{overview.dotenv}</pre>
      <p className="text-helper text-xs">The workspace shell also loads these as environment variables from <code className="font-mono">/workspace/.runverse/env.sh</code>.</p>
    </Modal>
  );
}
