// Pieces shared by the SQL, MongoDB and Redis workbenches: predefined commands, mock data, sample data.
import { createAsync } from '@solidjs/router';
import { ChevronRightIcon, PlayIcon, SparklesIcon, TerminalIcon, Wand2Icon } from 'lucide-solid';
import { createSignal, For, Show, type JSX } from 'solid-js';
import { createStore } from 'solid-js/store';
import { siLaravel } from 'simple-icons';
import { Button, toast } from '@/components/ui';
import { dbApi, isSqlEngine, type CommandInfo, type EngineId, type QueryReply } from './api';
import { commandsQuery, settle } from './queries';
import { ConfirmTyped, DbModal, Field, ResultGrid, Spinner } from './ui';

// ---- predefined commands ----
const LARAVEL: { cmd: string; label: string; description: string; danger?: boolean }[] = [
  { cmd: 'php artisan migrate', label: 'Migrate', description: 'Run the pending migrations.' },
  { cmd: 'php artisan migrate:status', label: 'Migration status', description: 'Which migrations ran.' },
  { cmd: 'php artisan db:seed', label: 'Seed', description: 'Run the database seeders.' },
  { cmd: 'php artisan migrate:rollback', label: 'Roll back', description: 'Undo the last batch of migrations.', danger: true },
  { cmd: 'php artisan migrate:fresh --seed', label: 'Fresh + seed', description: 'Drop every table, migrate again, then seed.', danger: true },
];
const GROUPS = ['Inspect', 'Manage', 'Danger'] as const;

type Reply = QueryReply & { reply?: unknown; statements: string[] };

export function CommandsPanel(props: {
  engine: EngineId; workspaceId: string; db: string; tables: string[]; isLaravel: boolean; onRunInTerminal?: (c: string) => void;
}) {
  const list = createAsync(() => settle(commandsQuery(props.workspaceId, props.engine)));
  const [asking, setAsking] = createSignal<CommandInfo | null>(null);
  const [confirming, setConfirming] = createSignal<{ c: CommandInfo; params: Record<string, string> } | null>(null);
  const [last, setLast] = createSignal<{ c: CommandInfo; reply: Reply } | null>(null);
  const [laravelDanger, setLaravelDanger] = createSignal<string | null>(null);
  const [running, setRunning] = createSignal<string | null>(null);

  const run = async (c: CommandInfo, params: Record<string, string>) => {
    setRunning(c.id);
    try {
      const reply = await dbApi(props.workspaceId).runCommand(props.engine, c.id, props.db, params);
      setLast({ c, reply });
      if (c.danger) toast.success(`${c.label}: done`);
    } finally {
      setRunning(null);
    }
  };
  const start = (c: CommandInfo, params: Record<string, string> = {}) => {
    if (c.params?.length && !Object.keys(params).length) return setAsking(c);
    if (c.danger) return setConfirming({ c, params });
    run(c, params).catch(e => toast.error((e as Error).message));
  };
  const toTerminal = (cmd: string) => {
    if (props.onRunInTerminal) { props.onRunInTerminal(cmd); toast.success(`Sent to the terminal: ${cmd}`); }
    else navigator.clipboard?.writeText(cmd).then(() => toast.success(`Copied: ${cmd}`)).catch(() => {});
  };
  const confirmWord = (x: { params: Record<string, string> }) =>
    x.params.table || (props.engine === 'redis' ? 'flush' : props.db.replace(/\.(sqlite3?|db)$/, ''));

  return (
    <div class="db-split">
      <div class="db-commands">
        <Show when={props.isLaravel}>
          <section class="db-command-group">
            <h3 class="lp-label db-laravel">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d={siLaravel.path} /></svg>Laravel
            </h3>
            <For each={LARAVEL}>
              {l => (
                <CommandButton label={l.label} description={l.description} code={l.cmd} danger={l.danger} icon={<TerminalIcon />}
                  onClick={() => (l.danger ? setLaravelDanger(l.cmd) : toTerminal(l.cmd))} />
              )}
            </For>
          </section>
        </Show>
        <Show when={list()} fallback={<Spinner class="db-spinner-pad" />}>
          {result => (
            <Show when={result().value} fallback={<p class="db-error">{result().error?.message}</p>}>
              {items => (
                <For each={GROUPS}>
                  {g => (
                    <Show when={items().filter(c => c.group === g).length}>
                      <section class="db-command-group">
                        <h3 class="lp-label" classList={{ 'danger-text': g === 'Danger' }}>{g === 'Danger' ? 'Destructive' : g}</h3>
                        <For each={items().filter(c => c.group === g)}>
                          {c => (
                            <CommandButton label={c.label} description={c.description} code={c.preview.join(';\n')} danger={c.danger}
                              busy={running() === c.id} onClick={() => start(c)} />
                          )}
                        </For>
                      </section>
                    </Show>
                  )}
                </For>
              )}
            </Show>
          )}
        </Show>
      </div>
      <div class="db-col">
        <Show when={last()} fallback={<p class="db-hint db-pad-lg">Pick a command on the left. Its result shows here; destructive ones ask first.</p>}>
          {l => (
            <>
              <div class="db-result-head">
                <span class="db-strong">{l().c.label}</span>
                <code class="helper truncate">{l().reply.statements?.join('; ')}</code>
              </div>
              <div class="db-scroll">
                <Show
                  when={isSqlEngine(props.engine) && l().reply.results}
                  fallback={<pre class="db-pre">{typeof l().reply.reply === 'string' ? (l().reply.reply as string) : JSON.stringify(l().reply.reply, null, 2)}</pre>}
                >
                  {results => (
                    <For each={results()}>
                      {r => (
                        <div class="db-col" classList={{ 'db-result-many': results().length > 1 }}>
                          <ResultGrid result={r} name={l().c.id} />
                        </div>
                      )}
                    </For>
                  )}
                </Show>
              </div>
            </>
          )}
        </Show>
      </div>
      <Show when={asking()}>
        {c => <ParamsDialog c={c()} tables={props.tables} onClose={() => setAsking(null)} onRun={params => { const x = c(); setAsking(null); start(x, params); }} />}
      </Show>
      <Show when={confirming()}>
        {x => (
          <ConfirmTyped
            title={`${x().c.label}?`} message={`${x().c.description} This can't be undone.`}
            word={confirmWord(x())} action={x().c.label}
            onConfirm={() => run(x().c, x().params)} onClose={() => setConfirming(null)}
          />
        )}
      </Show>
      <Show when={laravelDanger()}>
        {cmd => (
          <ConfirmTyped title={`Run ${cmd()}?`} message="This changes or drops tables in your database." word="yes" action="Run in terminal"
            onConfirm={() => toTerminal(cmd())} onClose={() => setLaravelDanger(null)} />
        )}
      </Show>
    </div>
  );
}

function CommandButton(props: {
  label: string; description: string; code?: string; danger?: boolean; busy?: boolean; icon?: JSX.Element; onClick: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="db-card db-command" classList={{ 'is-danger': props.danger }}>
      <div class="db-command-row">
        <button type="button" class="db-disclosure" aria-label={open() ? 'Hide what it runs' : 'Show what it runs'} onClick={() => setOpen(o => !o)}>
          <ChevronRightIcon classList={{ 'is-open': open() }} />
        </button>
        <span class="db-command-text">
          <span class="db-command-label" classList={{ 'danger-text': props.danger }}>{props.label}</span>
          <span class="helper truncate">{props.description}</span>
        </span>
        <Button size="xs" variant={props.danger ? 'danger' : 'outline'} onClick={() => props.onClick()} disabled={props.busy}>
          <Show when={props.busy} fallback={props.icon ?? <PlayIcon />}><Spinner /></Show>Run
        </Button>
      </div>
      <Show when={open() && props.code}><pre class="db-code">{props.code}</pre></Show>
    </div>
  );
}

function ParamsDialog(props: { c: CommandInfo; tables: string[]; onClose: () => void; onRun: (p: Record<string, string>) => void }) {
  const [values, setValues] = createStore<Record<string, string>>(
    Object.fromEntries((props.c.params ?? []).map(p => [p.name, p.kind === 'table' ? props.tables[0] ?? '' : ''])),
  );
  const ok = () => (props.c.params ?? []).every(p => values[p.name]?.trim());
  return (
    <DbModal title={props.c.label} description={props.c.description} onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" variant={props.c.danger ? 'danger' : 'primary'} disabled={!ok()} onClick={() => props.onRun({ ...values })}>Continue</Button>
    </>}>
      <For each={props.c.params ?? []}>
        {p => (
          <Field label={p.label}>
            <Show
              when={p.kind === 'table'}
              fallback={
                <input class="field field-sm db-mono-field" type={p.kind === 'password' ? 'password' : 'text'} value={values[p.name]} placeholder={p.placeholder}
                  onInput={e => setValues(p.name, e.currentTarget.value)} autocomplete="off" />
              }
            >
              <select class="field field-sm" value={values[p.name]} onChange={e => setValues(p.name, e.currentTarget.value)}>
                <For each={props.tables}>{t => <option>{t}</option>}</For>
              </select>
            </Show>
          </Field>
        )}
      </For>
    </DbModal>
  );
}

// ---- mock data ----
export function MockDialog(props: {
  engine: EngineId; workspaceId: string; db: string; tables: string[]; initial?: string; onDone: () => void; onClose: () => void;
}) {
  const [table, setTable] = createSignal(props.initial && props.tables.includes(props.initial) ? props.initial : props.tables[0] ?? '');
  const [count, setCount] = createSignal(100);
  const [pending, setPending] = createSignal(false);
  const noun = () => (props.engine === 'mongo' ? 'documents' : 'rows');
  const go = async () => {
    setPending(true);
    try {
      const r = await dbApi(props.workspaceId).mock(props.engine, props.db, table(), count());
      toast.success(`Added ${r.inserted} fake ${noun()} to ${table()}`);
      props.onDone(); props.onClose();
    } catch (e) { toast.error((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal
      title="Generate mock data" onClose={props.onClose}
      description={props.engine === 'mongo'
        ? 'New documents shaped like the latest one in the collection, with realistic names, emails, dates and numbers.'
        : 'Values follow each column: names, emails, phones, addresses, prices, dates, UUIDs… Foreign keys pick existing rows; auto ids are left to the database.'}
      footer={<>
        <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" disabled={!table() || pending()} onClick={go}>
          <Show when={pending()} fallback={<Wand2Icon />}><Spinner /></Show>Generate {count()} {noun()}
        </Button>
      </>}
    >
      <Field label={props.engine === 'mongo' ? 'Collection' : 'Table'}>
        <select class="field field-sm" value={table()} onChange={e => setTable(e.currentTarget.value)}>
          <For each={props.tables}>{t => <option>{t}</option>}</For>
        </select>
      </Field>
      <Field label={`Number of ${noun()}`}>
        <div class="db-row">
          <For each={[10, 100, 500, 1000]}>
            {n => <Button size="xs" variant={count() === n ? 'primary' : 'outline'} onClick={() => setCount(n)}>{n}</Button>}
          </For>
          <input class="field field-sm db-count" type="number" min={1} max={10000} value={count()}
            onInput={e => setCount(Math.max(1, Math.min(10000, Number(e.currentTarget.value) || 1)))} />
        </div>
      </Field>
    </DbModal>
  );
}

// ---- sample datasets ----
const DATASETS = [
  { id: 'users', label: 'Users', note: '50 people with emails and hashed passwords' },
  { id: 'products', label: 'Products', note: '40 products with SKU, price and stock' },
  { id: 'posts', label: 'Posts', note: '100 blog posts by users (needs users)' },
  { id: 'orders', label: 'Orders', note: '150 orders of products by users (needs both)' },
];

export function SampleDialog(props: { engine: EngineId; workspaceId: string; db: string | number; onDone: () => void; onClose: () => void }) {
  const [pick, setPick] = createSignal<string[]>(DATASETS.map(d => d.id));
  const [pending, setPending] = createSignal(false);
  const toggle = (id: string) => setPick(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id]));
  const go = async () => {
    setPending(true);
    try {
      // Keep the datasets in their own order, as a Set would.
      await dbApi(props.workspaceId).sample(props.engine, props.db, DATASETS.map(d => d.id).filter(id => pick().includes(id)));
      toast.success(props.engine === 'redis' ? 'Sample keys loaded' : 'Sample data loaded');
      props.onDone(); props.onClose();
    } catch (e) { toast.error((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal
      title="Load sample data" onClose={props.onClose}
      description={props.engine === 'redis'
        ? 'Adds user hashes, a leaderboard (sorted set), an email queue (list), tags (set) and cached pages with a TTL.'
        : `Creates ${props.engine === 'mongo' ? 'collections' : 'tables'} and fills them with related, realistic data. Missing dependencies are added too.`}
      footer={<>
        <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" disabled={pending() || (props.engine !== 'redis' && !pick().length)} onClick={go}>
          <Show when={pending()} fallback={<SparklesIcon />}><Spinner /></Show>Load
        </Button>
      </>}
    >
      <Show when={props.engine !== 'redis'}>
        <div class="db-stack">
          <For each={DATASETS}>
            {d => (
              <label class="db-choice">
                <input type="checkbox" checked={pick().includes(d.id)} onChange={() => toggle(d.id)} />
                <span class="db-choice-text"><span class="db-command-label">{d.label}</span><span class="helper">{d.note}</span></span>
              </label>
            )}
          </For>
        </div>
      </Show>
    </DbModal>
  );
}
