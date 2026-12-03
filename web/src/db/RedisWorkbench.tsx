// Redis: key browser with pattern search, type-aware editor, TTL, and a command console.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Clock, KeyRound, Link2, Loader2, Pencil, Plus, RefreshCw, Save, Search, Sparkles, Terminal as TerminalIcon, Trash2, X, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { dbApi, type DbApi, type EngineState, type RedisKey, type RedisValue } from './api';
import { ConfirmTyped, Empty, Field, IconButton, Modal, selectClass, Tabs } from './ui';
import { CommandsPanel, SampleDialog } from './shared';
import { ConnectionView } from './ConnectionView';

type Tab = 'keys' | 'console' | 'commands' | 'connection';
const TYPES = ['string', 'hash', 'list', 'set', 'zset'] as const;
const TYPE_TONE: Record<string, string> = { string: 'text-(--syn-string)', hash: 'text-(--syn-function)', list: 'text-(--syn-type)', set: 'text-(--syn-number)', zset: 'text-(--syn-meta)', stream: 'text-(--syn-keyword)' };

export function RedisWorkbench({ state, workspaceId, isLaravel, onRunInTerminal, onShowEnv }: {
  state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const api = useMemo(() => dbApi(workspaceId), [workspaceId]);
  const qc = useQueryClient();
  const [db, setDb] = useState(0);
  const [pattern, setPattern] = useState('*');
  const [applied, setApplied] = useState('*');
  const [type, setType] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('keys');
  const [dialog, setDialog] = useState<null | 'new' | 'sample'>(null);
  const [extra, setExtra] = useState<RedisKey[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const keysKey = ['db-redis-keys', workspaceId, db, applied, type];
  const keys = useQuery({ queryKey: keysKey, queryFn: () => api.redisKeys(db, applied, type) });
  useEffect(() => { setExtra([]); setCursor(keys.data && !keys.data.done ? keys.data.cursor : null); }, [keys.data]);
  const all = [...(keys.data?.keys ?? []), ...extra];
  const refresh = () => qc.invalidateQueries({ queryKey: ['db-redis-keys', workspaceId] });
  const more = async () => {
    if (!cursor) return;
    const r = await api.redisKeys(db, applied, type, cursor);
    setExtra(e => [...e, ...r.keys]);
    setCursor(r.done ? null : r.cursor);
  };

  const tabs = [
    { id: 'keys' as const, label: 'Keys', icon: <KeyRound /> },
    { id: 'console' as const, label: 'Console', icon: <TerminalIcon /> },
    { id: 'commands' as const, label: 'Commands', icon: <Zap /> },
    { id: 'connection' as const, label: 'Connection', icon: <Link2 /> },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Tabs tabs={tabs} value={tab} onChange={setTab} right={
        <select className={cn(selectClass, 'h-7')} value={db} onChange={e => { setDb(Number(e.target.value)); setSelected(null); }} aria-label="Redis database">
          {Array.from({ length: 16 }, (_, i) => <option key={i} value={i}>db {i}</option>)}
        </select>
      } />
      <div className="min-h-0 flex-1">
        {tab === 'connection' && <ConnectionView state={state} api={api} onShowEnv={onShowEnv} />}
        {tab === 'commands' && <CommandsPanel engine="redis" api={api} db={String(db)} tables={[]} isLaravel={isLaravel} onRunInTerminal={onRunInTerminal} />}
        {tab === 'console' && <RedisConsole api={api} db={db} onChanged={refresh} />}
        {tab === 'keys' && (
          <div className="flex h-full min-h-0">
            <aside className="bg-chrome flex w-80 shrink-0 flex-col border-r" aria-label="Keys">
              <form className="grid gap-1.5 border-b p-2" onSubmit={e => { e.preventDefault(); setApplied(pattern || '*'); }}>
                <div className="flex items-center gap-1">
                  <div className="relative flex-1">
                    <Search className="text-helper pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
                    <Input value={pattern} onChange={e => setPattern(e.target.value)} placeholder="user:* or *session*" className="bg-background h-7 pl-7 font-mono text-xs" spellCheck={false} />
                  </div>
                  <IconButton label="Refresh" onClick={refresh}><RefreshCw /></IconButton>
                  <IconButton label="New key" onClick={() => setDialog('new')}><Plus /></IconButton>
                </div>
                <div className="flex items-center gap-1">
                  <select className={cn(selectClass, 'h-7 flex-1')} value={type} onChange={e => setType(e.target.value)} aria-label="Type">
                    <option value="">All types</option>{[...TYPES, 'stream'].map(t => <option key={t}>{t}</option>)}
                  </select>
                  <Button size="xs" variant="ghost" type="button" onClick={() => setDialog('sample')}><Sparkles />Sample</Button>
                </div>
              </form>
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {keys.isLoading && <p className="text-helper flex items-center gap-2 px-3 py-2 text-xs"><Loader2 className="size-3.5 animate-spin" />Scanning…</p>}
                {keys.error && <p className="text-destructive px-3 py-2 text-xs">{keys.error.message}</p>}
                {all.map(k => (
                  <button key={k.key} type="button" onClick={() => setSelected(k.key)}
                    className={cn('flex h-7 w-full items-center gap-2 px-3 text-left', selected === k.key ? 'bg-brand-soft' : 'hover:bg-layer-hover')}>
                    <span className={cn('w-12 shrink-0 font-mono text-[10.5px] font-semibold uppercase', TYPE_TONE[k.type])}>{k.type}</span>
                    <span className={cn('min-w-0 flex-1 truncate font-mono text-[12.5px]', selected === k.key && 'text-brand')}>{k.key}</span>
                    {k.ttlMs > 0 && <Clock className="text-helper size-3 shrink-0" aria-label="Expires" />}
                  </button>
                ))}
                {cursor && <Button size="xs" variant="ghost" className="mx-2 my-1" onClick={() => void more()}>Load more</Button>}
                {keys.data && !all.length && <p className="text-helper px-3 py-2 text-xs">No key matches {applied}.</p>}
              </div>
              {keys.data && <p className="text-helper shrink-0 border-t px-3 py-1.5 text-[11px]">{all.length} shown · {keys.data.dbsize} keys in db {db}</p>}
            </aside>
            <div className="min-w-0 flex-1">
              {selected
                ? <KeyView key={`${db}/${selected}`} api={api} ws={workspaceId} db={db} k={selected} onGone={() => { setSelected(null); refresh(); }} onRenamed={to => { setSelected(to); refresh(); }} />
                : <Empty icon={<KeyRound />} title="Pick a key" action={<Button size="sm" variant="outline" onClick={() => setDialog('new')}><Plus />New key</Button>}>Search with a pattern like <code className="font-mono">cache:*</code>. Values open in an editor that knows their type.</Empty>}
            </div>
          </div>
        )}
      </div>
      {dialog === 'new' && <NewKey api={api} db={db} onClose={() => setDialog(null)} onDone={k => { refresh(); setSelected(k); }} />}
      {dialog === 'sample' && <SampleDialog engine="redis" api={api} db={db} onDone={refresh} onClose={() => setDialog(null)} />}
    </div>
  );
}

const ttlText = (ms: number) => (ms < 0 ? 'No expiry' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** The value as rows the editor can change: [field, value] for hash/zset, [value] for list/set. */
function toRows(v: RedisValue): string[][] {
  if (v.type === 'hash') return (v.value as [string, string][]).map(([f, x]) => [f, x]);
  if (v.type === 'zset') return (v.value as [string, number][]).map(([m, s]) => [m, String(s)]);
  if (v.type === 'list' || v.type === 'set') return (v.value as string[]).map(x => [x]);
  return [];
}

function KeyView({ api, ws, db, k, onGone, onRenamed }: { api: DbApi; ws: string; db: number; k: string; onGone: () => void; onRenamed: (to: string) => void }) {
  const qc = useQueryClient();
  const value = useQuery({ queryKey: ['db-redis-key', ws, db, k], queryFn: () => api.redisGet(db, k), retry: false });
  const v = value.data;
  const [text, setText] = useState('');
  const [rows, setRows] = useState<string[][]>([]);
  const [dirty, setDirty] = useState(false);
  const [ttlOpen, setTtlOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  useEffect(() => { if (v) { setText(typeof v.value === 'string' ? v.value : ''); setRows(toRows(v)); setDirty(false); } }, [v]);
  const reload = () => qc.invalidateQueries({ queryKey: ['db-redis-key', ws, db, k] });
  const save = useMutation({
    mutationFn: () => {
      const val = v!.type === 'string' ? text : v!.type === 'zset' ? rows.map(([m, s]) => [m, Number(s)]) : v!.type === 'hash' ? rows : rows.map(r => r[0]);
      return api.redisSet(db, { key: k, type: v!.type, value: val });
    },
    onSuccess: () => { toast.success('Saved'); reload(); },
    onError: e => toast.error(e.message),
  });
  if (value.error) return <Empty title="Key not found">{value.error.message}</Empty>;
  if (!v) return <p className="text-helper flex items-center gap-2 p-4 text-xs"><Loader2 className="size-3.5 animate-spin" />Loading…</p>;
  const pair = v.type === 'hash' || v.type === 'zset';
  const editable = (TYPES as readonly string[]).includes(v.type) && !v.truncated;
  const edit = (i: number, j: number, x: string) => { setRows(rs => rs.map((r, a) => (a === i ? r.map((c, b) => (b === j ? x : c)) : r))); setDirty(true); };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
        <span className={cn('rounded-full border px-2 font-mono text-[11px] font-semibold uppercase', TYPE_TONE[v.type])}>{v.type}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold" title={k}>{k}</code>
        <Button size="xs" variant="ghost" onClick={() => setTtlOpen(true)}><Clock />{ttlText(v.ttlMs)}</Button>
        <span className="text-helper text-xs">{v.type === 'string' ? `${v.length} bytes` : `${v.length} items`}</span>
        <IconButton label="Rename" onClick={() => setRenaming(true)}><Pencil /></IconButton>
        <IconButton label="Reload" onClick={reload}><RefreshCw /></IconButton>
        <IconButton label="Delete key" danger onClick={() => setDeleting(true)}><Trash2 /></IconButton>
        {editable && <Button size="xs" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>{save.isPending ? <Loader2 className="animate-spin" /> : <Save />}Save</Button>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {v.truncated && <p className="text-warn mb-2 text-xs">Only the first {v.type === 'string' ? '1 MB' : '1000 items'} are shown, so editing is off for this key.</p>}
        {v.type === 'string' && (
          <textarea value={text} onChange={e => { setText(e.target.value); setDirty(true); }} readOnly={!editable} spellCheck={false}
            className="border-border-strong bg-background focus-visible:border-brand h-full min-h-48 w-full resize-none rounded-(--r-md) border p-3 font-mono text-[12.5px] leading-relaxed outline-none" />
        )}
        {(pair || v.type === 'list' || v.type === 'set') && (
          <div className="overflow-hidden rounded-(--r-md) border">
            <table className="w-full border-collapse font-mono text-[12.5px]">
              <thead className="bg-layer text-left font-sans text-xs"><tr>
                <th className="w-12 border-b px-2 py-1.5 text-right font-semibold">#</th>
                <th className="border-b px-2 py-1.5 font-semibold">{v.type === 'hash' ? 'Field' : 'Member'}{v.type === 'list' ? ' (value)' : ''}</th>
                {pair && <th className="border-b px-2 py-1.5 font-semibold">{v.type === 'zset' ? 'Score' : 'Value'}</th>}
                <th className="w-10 border-b" />
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i} className="hover:bg-layer-hover/40">
                    <td className="text-helper border-b px-2 text-right tabular-nums">{i}</td>
                    {r.map((c, j) => (
                      <td key={j} className="border-b p-0">
                        <input value={c} readOnly={!editable} onChange={e => edit(i, j, e.target.value)} className="h-8 w-full bg-transparent px-2 outline-none focus:bg-(--layer-2)" />
                      </td>
                    ))}
                    <td className="border-b text-center">{editable && <IconButton label="Remove" danger onClick={() => { setRows(rs => rs.filter((_, a) => a !== i)); setDirty(true); }}><X /></IconButton>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {editable && <div className="bg-layer border-t px-2 py-1.5"><Button size="xs" variant="ghost" onClick={() => { setRows(rs => [...rs, pair ? ['', v.type === 'zset' ? '0' : ''] : ['']]); setDirty(true); }}><Plus />Add {v.type === 'hash' ? 'field' : 'item'}</Button></div>}
          </div>
        )}
        {v.type === 'stream' && <pre className="font-mono text-[12px]">{JSON.stringify(v.value, null, 2)}</pre>}
      </div>
      {ttlOpen && <TtlDialog current={v.ttlMs} onClose={() => setTtlOpen(false)} onSave={async s => { await api.redisTtl(db, k, s); toast.success(s ? `Expires in ${s} s` : 'Expiry removed'); reload(); }} />}
      {renaming && <RenameKey current={k} onClose={() => setRenaming(false)} onSave={async to => { await api.redisRename(db, k, to); onRenamed(to); }} />}
      {deleting && <ConfirmTyped title="Delete this key?" message={k} word="delete" action="Delete key" onConfirm={async () => { await api.redisDelete(db, [k]); toast.success('Key deleted'); onGone(); }} onClose={() => setDeleting(false)} />}
    </div>
  );
}

function TtlDialog({ current, onClose, onSave }: { current: number; onClose: () => void; onSave: (s: number | null) => Promise<void> }) {
  const [s, setS] = useState(current > 0 ? String(Math.round(current / 1000)) : '');
  return (
    <Modal title="Expiry (TTL)" description="The key is deleted automatically after this many seconds. Empty: never expires." onClose={onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={() => onSave(null).then(onClose)}>Remove expiry</Button>
      <Button size="sm" disabled={!Number(s)} onClick={() => onSave(Number(s)).then(onClose)}>Set</Button>
    </>}>
      <div className="flex flex-wrap gap-1.5">{[[60, '1 min'], [600, '10 min'], [3600, '1 h'], [86400, '1 day']].map(([n, l]) => <Button key={n} size="xs" variant="outline" onClick={() => setS(String(n))}>{l}</Button>)}</div>
      <Input value={s} onChange={e => setS(e.target.value.replace(/\D/g, ''))} placeholder="seconds" className="bg-background h-8 w-40 font-mono text-[12.5px]" />
    </Modal>
  );
}

function RenameKey({ current, onClose, onSave }: { current: string; onClose: () => void; onSave: (to: string) => Promise<void> }) {
  const [to, setTo] = useState(current);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Rename key" onClose={onClose} footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button size="sm" disabled={!to || to === current} onClick={() => onSave(to).then(onClose).catch(e => setError(e.message))}>Rename</Button></>}>
      <Input autoFocus value={to} onChange={e => setTo(e.target.value)} className="bg-background h-9 font-mono text-[13px]" />
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

function NewKey({ api, db, onClose, onDone }: { api: DbApi; db: number; onClose: () => void; onDone: (k: string) => void }) {
  const [key, setKey] = useState('');
  const [type, setType] = useState<(typeof TYPES)[number]>('string');
  const [value, setValue] = useState('');
  const [ttl, setTtl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const hint = { string: 'The value', hash: 'One field=value per line', list: 'One item per line', set: 'One member per line', zset: 'One "score member" per line' }[type];
  const save = async () => {
    const lines = value.split('\n').map(l => l.trim()).filter(Boolean);
    const v = type === 'string' ? value
      : type === 'hash' ? lines.map(l => { const i = l.indexOf('='); return i < 0 ? [l, ''] : [l.slice(0, i), l.slice(i + 1)]; })
      : type === 'zset' ? lines.map(l => { const [s, ...m] = l.split(/\s+/); return [m.join(' '), Number(s)]; }) : lines;
    try { await api.redisSet(db, { key, type, value: v, ttlSeconds: Number(ttl) || null, create: true }); toast.success(`${key} created`); onDone(key); onClose(); }
    catch (e) { setError((e as Error).message); }
  };
  return (
    <Modal title="New key" onClose={onClose} footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" disabled={!key} onClick={save}>Create</Button></>}>
      <Field label="Key"><Input autoFocus value={key} onChange={e => setKey(e.target.value)} placeholder="user:42" className="bg-background h-8 font-mono text-[12.5px]" /></Field>
      <Field label="Type">
        <div className="flex flex-wrap gap-1.5">{TYPES.map(t => <Button key={t} size="xs" variant={type === t ? 'default' : 'outline'} onClick={() => setType(t)}>{t}</Button>)}</div>
      </Field>
      <Field label={hint}>
        <textarea value={value} onChange={e => setValue(e.target.value)} rows={5} spellCheck={false} placeholder={type === 'hash' ? 'name=Ada\nemail=ada@example.com' : type === 'zset' ? '100 alice\n80 bob' : ''}
          className="border-border-strong bg-background focus-visible:border-brand rounded-(--r-sm) border p-2 font-mono text-[12.5px] outline-none" />
      </Field>
      <Field label="Expires after (seconds, optional)"><Input value={ttl} onChange={e => setTtl(e.target.value.replace(/\D/g, ''))} className="bg-background h-8 w-40 font-mono text-[12.5px]" /></Field>
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

/** A small redis-cli: type a command, see the reply, arrow keys walk the history. */
function RedisConsole({ api, db, onChanged }: { api: DbApi; db: number; onChanged: () => void }) {
  const [lines, setLines] = useState<{ cmd: string; out: string; error?: boolean }[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const past = useRef<string[]>([]);
  const pos = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [lines]);
  const run = async () => {
    const cmd = input.trim();
    if (!cmd || busy) return;
    past.current = [...past.current.filter(c => c !== cmd), cmd];
    pos.current = past.current.length;
    setInput(''); setBusy(true);
    try {
      const r = await api.redisCommand(db, cmd);
      setLines(l => [...l, { cmd, out: format(r.reply) }]);
      if (!/^(get|hget|hgetall|lrange|smembers|zrange|type|ttl|pttl|exists|keys|scan|info|dbsize|strlen|llen|scard|zcard|hlen|ping|echo|time|config|client|slowlog|memory|object|dump)\b/i.test(cmd)) onChanged();
    } catch (e) {
      setLines(l => [...l, { cmd, out: (e as Error).message, error: true }]);
    } finally { setBusy(false); }
  };
  return (
    <div className="bg-background flex h-full min-h-0 flex-col font-mono text-[12.5px]">
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {!lines.length && <p className="text-helper font-sans text-xs">Commands run on db {db}. Try <code className="font-mono">INFO memory</code>, <code className="font-mono">HGETALL user:1</code> or <code className="font-mono">ZRANGE leaderboard 0 -1 WITHSCORES</code>. ↑ and ↓ walk the history.</p>}
        {lines.map((l, i) => (
          <div key={i} className="mb-2">
            <div className="font-semibold"><span className="text-brand">{db}&gt;</span> {l.cmd}</div>
            <pre className={cn('break-words whitespace-pre-wrap', l.error ? 'text-destructive' : 'text-muted-foreground')}>{l.out}</pre>
          </div>
        ))}
        <div ref={end} />
      </div>
      <form className="flex items-center gap-2 border-t px-3 py-2" onSubmit={e => { e.preventDefault(); void run(); }}>
        <span className="text-brand font-semibold">{db}&gt;</span>
        <input
          autoFocus value={input} onChange={e => setInput(e.target.value)} spellCheck={false} aria-label="Redis command" className="min-w-0 flex-1 bg-transparent outline-none"
          onKeyDown={e => {
            if (e.key === 'ArrowUp' && pos.current > 0) { e.preventDefault(); pos.current--; setInput(past.current[pos.current] ?? ''); }
            if (e.key === 'ArrowDown') { e.preventDefault(); pos.current = Math.min(past.current.length, pos.current + 1); setInput(past.current[pos.current] ?? ''); }
          }}
        />
        {busy && <Loader2 className="text-helper size-3.5 animate-spin" />}
      </form>
    </div>
  );
}

function format(v: unknown, indent = ''): string {
  if (v === null || v === undefined) return '(nil)';
  if (typeof v === 'number') return `(integer) ${v}`;
  if (typeof v === 'string') return v.includes('\n') ? v.replace(/\r/g, '') : `"${v}"`;
  if (Array.isArray(v)) return v.length ? v.map((x, i) => `${indent}${i + 1}) ${format(x, indent + '   ').trimStart()}`).join('\n') : '(empty array)';
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([k, x], i) => `${indent}${i + 1}) "${k}" => ${format(x, indent + '   ').trimStart()}`).join('\n') || '(empty map)';
  return String(v);
}
