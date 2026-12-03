// Pieces shared by the SQL, MongoDB and Redis workbenches: predefined commands, mock data, sample data.
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronRight, Loader2, Play, Sparkles, Terminal as TerminalIcon, Wand2 } from 'lucide-react';
import { siLaravel } from 'simple-icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { isSqlEngine, type CommandInfo, type DbApi, type EngineId, type QueryReply } from './api';
import { ConfirmTyped, Field, Modal, ResultGrid, selectClass } from './ui';

// ---- predefined commands ----
const LARAVEL: { cmd: string; label: string; description: string; danger?: boolean }[] = [
  { cmd: 'php artisan migrate', label: 'Migrate', description: 'Run the pending migrations.' },
  { cmd: 'php artisan migrate:status', label: 'Migration status', description: 'Which migrations ran.' },
  { cmd: 'php artisan db:seed', label: 'Seed', description: 'Run the database seeders.' },
  { cmd: 'php artisan migrate:rollback', label: 'Roll back', description: 'Undo the last batch of migrations.', danger: true },
  { cmd: 'php artisan migrate:fresh --seed', label: 'Fresh + seed', description: 'Drop every table, migrate again, then seed.', danger: true },
];

type Reply = QueryReply & { reply?: unknown; statements: string[] };

export function CommandsPanel({ engine, api, db, tables, isLaravel, onRunInTerminal }: {
  engine: EngineId; api: DbApi; db: string; tables: string[]; isLaravel: boolean; onRunInTerminal?: (c: string) => void;
}) {
  const list = useQuery({ queryKey: ['db-commands', engine], queryFn: () => api.commands(engine), staleTime: Infinity });
  const [asking, setAsking] = useState<CommandInfo | null>(null);
  const [confirming, setConfirming] = useState<{ c: CommandInfo; params: Record<string, string> } | null>(null);
  const [last, setLast] = useState<{ c: CommandInfo; reply: Reply } | null>(null);
  const [laravelDanger, setLaravelDanger] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: ({ c, params }: { c: CommandInfo; params: Record<string, string> }) => api.runCommand(engine, c.id, db, params),
    onSuccess: (reply, { c }) => { setLast({ c, reply }); if (c.danger) toast.success(`${c.label}: done`); },
    onError: e => toast.error(e.message),
  });
  const start = (c: CommandInfo, params: Record<string, string> = {}) => {
    if (c.params?.length && !Object.keys(params).length) return setAsking(c);
    if (c.danger) return setConfirming({ c, params });
    run.mutate({ c, params });
  };
  const toTerminal = (cmd: string) => {
    if (onRunInTerminal) { onRunInTerminal(cmd); toast.success(`Sent to the terminal: ${cmd}`); }
    else navigator.clipboard?.writeText(cmd).then(() => toast.success(`Copied: ${cmd}`)).catch(() => {});
  };
  const groups = ['Inspect', 'Manage', 'Danger'] as const;

  return (
    <div className="flex h-full min-h-0">
      <div className="w-[22rem] shrink-0 overflow-y-auto border-r p-3">
        {isLaravel && (
          <section className="mb-4 grid gap-1.5">
            <h3 className="lp-label flex items-center gap-1.5">
              <svg viewBox="0 0 24 24" className="size-3.5 fill-[#FF2D20]" aria-hidden="true"><path d={siLaravel.path} /></svg>Laravel
            </h3>
            {LARAVEL.map(l => (
              <CommandButton key={l.cmd} label={l.label} description={l.description} code={l.cmd} danger={l.danger} icon={<TerminalIcon />}
                onClick={() => (l.danger ? setLaravelDanger(l.cmd) : toTerminal(l.cmd))} />
            ))}
          </section>
        )}
        {list.isLoading && <Loader2 className="text-helper m-3 size-4 animate-spin" />}
        {groups.map(g => {
          const items = (list.data ?? []).filter(c => c.group === g);
          if (!items.length) return null;
          return (
            <section key={g} className="mb-4 grid gap-1.5">
              <h3 className={cn('lp-label', g === 'Danger' && 'text-destructive')}>{g === 'Danger' ? 'Destructive' : g}</h3>
              {items.map(c => (
                <CommandButton key={c.id} label={c.label} description={c.description} code={c.preview.join(';\n')} danger={c.danger}
                  busy={run.isPending && run.variables?.c.id === c.id} onClick={() => start(c)} />
              ))}
            </section>
          );
        })}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {!last && <p className="text-helper p-6 text-xs">Pick a command on the left. Its result shows here; destructive ones ask first.</p>}
        {last && (
          <>
            <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3 text-xs">
              <span className="font-semibold">{last.c.label}</span>
              <code className="text-helper truncate font-mono">{last.reply.statements?.join('; ')}</code>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {isSqlEngine(engine) && last.reply.results
                ? last.reply.results.map((r, i) => <div key={i} className={cn('flex min-h-0 flex-col', last.reply.results.length === 1 ? 'h-full' : 'max-h-96 border-b')}><ResultGrid result={r} name={last.c.id} /></div>)
                : <pre className="p-3 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap">{typeof last.reply.reply === 'string' ? last.reply.reply : JSON.stringify(last.reply.reply, null, 2)}</pre>}
            </div>
          </>
        )}
      </div>
      {asking && <ParamsDialog c={asking} tables={tables} onClose={() => setAsking(null)} onRun={params => { setAsking(null); start(asking, params); }} />}
      {confirming && (
        <ConfirmTyped
          title={`${confirming.c.label}?`} message={`${confirming.c.description} This can't be undone.`}
          word={confirming.params.table || (engine === 'redis' ? 'flush' : db.replace(/\.(sqlite3?|db)$/, ''))} action={confirming.c.label}
          onConfirm={() => run.mutateAsync({ c: confirming.c, params: confirming.params })} onClose={() => setConfirming(null)}
        />
      )}
      {laravelDanger && (
        <ConfirmTyped title={`Run ${laravelDanger}?`} message="This changes or drops tables in your database." word="yes" action="Run in terminal"
          onConfirm={() => toTerminal(laravelDanger)} onClose={() => setLaravelDanger(null)} />
      )}
    </div>
  );
}

function CommandButton({ label, description, code, danger, busy, icon, onClick }: {
  label: string; description: string; code?: string; danger?: boolean; busy?: boolean; icon?: React.ReactNode; onClick: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cn('bg-layer rounded-(--r-md) border', danger && 'border-(--bad)/30')}>
      <div className="flex items-center gap-2 px-2.5 py-2">
        <button type="button" className="text-helper hover:text-foreground -ml-1 rounded-sm p-0.5" aria-label={open ? 'Hide what it runs' : 'Show what it runs'} onClick={() => setOpen(o => !o)}>
          <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        </button>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className={cn('text-[13px] font-medium', danger && 'text-destructive')}>{label}</span>
          <span className="text-helper truncate text-xs">{description}</span>
        </span>
        <Button size="xs" variant={danger ? 'destructive' : 'outline'} onClick={onClick} disabled={busy}>
          {busy ? <Loader2 className="animate-spin" /> : icon ?? <Play />}Run
        </Button>
      </div>
      {open && code && <pre className="bg-background mx-2.5 mb-2.5 overflow-x-auto rounded-(--r-sm) border p-2 font-mono text-[11.5px] leading-relaxed">{code}</pre>}
    </div>
  );
}

function ParamsDialog({ c, tables, onClose, onRun }: { c: CommandInfo; tables: string[]; onClose: () => void; onRun: (p: Record<string, string>) => void }) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries((c.params ?? []).map(p => [p.name, p.kind === 'table' ? tables[0] ?? '' : ''])));
  const ok = (c.params ?? []).every(p => values[p.name]?.trim());
  return (
    <Modal title={c.label} description={c.description} onClose={onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button size="sm" variant={c.danger ? 'destructive' : 'default'} disabled={!ok} onClick={() => onRun(values)}>Continue</Button>
    </>}>
      {(c.params ?? []).map(p => (
        <Field key={p.name} label={p.label}>
          {p.kind === 'table'
            ? <select className={selectClass} value={values[p.name]} onChange={e => setValues(v => ({ ...v, [p.name]: e.target.value }))}>{tables.map(t => <option key={t}>{t}</option>)}</select>
            : <Input type={p.kind === 'password' ? 'password' : 'text'} value={values[p.name]} placeholder={p.placeholder} onChange={e => setValues(v => ({ ...v, [p.name]: e.target.value }))} className="bg-layer-2 h-8 font-mono text-[13px]" autoComplete="off" />}
        </Field>
      ))}
    </Modal>
  );
}

// ---- mock data ----
export function MockDialog({ engine, api, db, tables, initial, onDone, onClose }: {
  engine: EngineId; api: DbApi; db: string; tables: string[]; initial?: string; onDone: () => void; onClose: () => void;
}) {
  const [table, setTable] = useState(initial && tables.includes(initial) ? initial : tables[0] ?? '');
  const [count, setCount] = useState(100);
  const noun = engine === 'mongo' ? 'documents' : 'rows';
  const go = useMutation({
    mutationFn: () => api.mock(engine, db, table, count),
    onSuccess: r => { toast.success(`Added ${r.inserted} fake ${noun} to ${table}`); onDone(); onClose(); },
    onError: e => toast.error(e.message),
  });
  return (
    <Modal
      title="Generate mock data" onClose={onClose}
      description={engine === 'mongo'
        ? 'New documents shaped like the latest one in the collection, with realistic names, emails, dates and numbers.'
        : 'Values follow each column: names, emails, phones, addresses, prices, dates, UUIDs… Foreign keys pick existing rows; auto ids are left to the database.'}
      footer={<>
        <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" disabled={!table || go.isPending} onClick={() => go.mutate()}>{go.isPending ? <Loader2 className="animate-spin" /> : <Wand2 />}Generate {count} {noun}</Button>
      </>}
    >
      <Field label={engine === 'mongo' ? 'Collection' : 'Table'}>
        <select className={selectClass} value={table} onChange={e => setTable(e.target.value)}>{tables.map(t => <option key={t}>{t}</option>)}</select>
      </Field>
      <Field label={`Number of ${noun}`}>
        <div className="flex items-center gap-1.5">
          {[10, 100, 500, 1000].map(n => (
            <Button key={n} size="xs" variant={count === n ? 'default' : 'outline'} onClick={() => setCount(n)}>{n}</Button>
          ))}
          <Input type="number" min={1} max={10000} value={count} onChange={e => setCount(Math.max(1, Math.min(10000, Number(e.target.value) || 1)))} className="bg-layer-2 ml-2 h-7 w-24 text-xs" />
        </div>
      </Field>
    </Modal>
  );
}

// ---- sample datasets ----
const DATASETS = [
  { id: 'users', label: 'Users', note: '50 people with emails and hashed passwords' },
  { id: 'products', label: 'Products', note: '40 products with SKU, price and stock' },
  { id: 'posts', label: 'Posts', note: '100 blog posts by users (needs users)' },
  { id: 'orders', label: 'Orders', note: '150 orders of products by users (needs both)' },
];

export function SampleDialog({ engine, api, db, onDone, onClose }: { engine: EngineId; api: DbApi; db: string | number; onDone: () => void; onClose: () => void }) {
  const [pick, setPick] = useState<Set<string>>(new Set(DATASETS.map(d => d.id)));
  const go = useMutation({
    mutationFn: () => api.sample(engine, db, [...pick]),
    onSuccess: () => { toast.success(engine === 'redis' ? 'Sample keys loaded' : 'Sample data loaded'); onDone(); onClose(); },
    onError: e => toast.error(e.message),
  });
  const toggle = (id: string) => setPick(p => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <Modal
      title="Load sample data" onClose={onClose}
      description={engine === 'redis'
        ? 'Adds user hashes, a leaderboard (sorted set), an email queue (list), tags (set) and cached pages with a TTL.'
        : `Creates ${engine === 'mongo' ? 'collections' : 'tables'} and fills them with related, realistic data. Missing dependencies are added too.`}
      footer={<>
        <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" disabled={go.isPending || (engine !== 'redis' && !pick.size)} onClick={() => go.mutate()}>{go.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />}Load</Button>
      </>}
    >
      {engine !== 'redis' && (
        <div className="grid gap-1.5">
          {DATASETS.map(d => (
            <label key={d.id} className="hover:bg-layer-hover flex cursor-pointer items-center gap-3 rounded-(--r-sm) border px-3 py-2">
              <input type="checkbox" checked={pick.has(d.id)} onChange={() => toggle(d.id)} className="accent-(--brand) size-4" />
              <span className="grid"><span className="text-[13px] font-medium">{d.label}</span><span className="text-helper text-xs">{d.note}</span></span>
            </label>
          ))}
        </div>
      )}
    </Modal>
  );
}
