// Redis: key browser with pattern search, type-aware editor, TTL, and a command console.
import { createAsync, revalidate } from '@solidjs/router';
import {
  ClockIcon, KeyRoundIcon, Link2Icon, PencilIcon, PlusIcon, RefreshCwIcon, SaveIcon, SearchIcon, SparklesIcon, TerminalIcon, Trash2Icon, XIcon, ZapIcon,
} from 'lucide-solid';
import { createEffect, createSignal, For, Index, Match, on, Show, Switch, untrack } from 'solid-js';
import { Button, toast } from '@/components/ui';
import { cx } from '@/lib/utils';
import { dbApi, type EngineState, type RedisKey, type RedisValue } from './api';
import { redisKeyQuery, redisKeysQuery, settle } from './queries';
import { ConfirmTyped, DbModal, Empty, Field, IconButton, Spinner, Tabs, type TabDef } from './ui';
import { CommandsPanel, SampleDialog } from './shared';
import { ConnectionView } from './ConnectionView';

type Tab = 'keys' | 'console' | 'commands' | 'connection';
const TYPES = ['string', 'hash', 'list', 'set', 'zset'] as const;
type KeyType = (typeof TYPES)[number];

const TABS: TabDef<Tab>[] = [
  { id: 'keys', label: 'Keys', icon: <KeyRoundIcon /> },
  { id: 'console', label: 'Console', icon: <TerminalIcon /> },
  { id: 'commands', label: 'Commands', icon: <ZapIcon /> },
  { id: 'connection', label: 'Connection', icon: <Link2Icon /> },
];

/** Each type in its syntax colour (`.db-type-hash` …). */
const typeClass = (t: string) => `db-type-${t}`;

export function RedisWorkbench(props: {
  state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const api = () => dbApi(props.workspaceId);
  const [db, setDb] = createSignal(0);
  const [pattern, setPattern] = createSignal('*');
  const [applied, setApplied] = createSignal('*');
  const [type, setType] = createSignal('');
  const [selected, setSelected] = createSignal<string | null>(null);
  const [tab, setTab] = createSignal<Tab>('keys');
  const [dialog, setDialog] = createSignal<null | 'new' | 'sample'>(null);
  const [extra, setExtra] = createSignal<RedisKey[]>([]);
  const [cursor, setCursor] = createSignal<string | null>(null);
  const keys = createAsync(() => settle(redisKeysQuery(props.workspaceId, db(), applied(), type())));
  createEffect(on(keys, k => { setExtra([]); setCursor(k?.value && !k.value.done ? k.value.cursor : null); }));
  const all = () => [...(keys()?.value?.keys ?? []), ...extra()];
  const refresh = () => revalidate(redisKeysQuery.key);
  const more = async () => {
    const c = cursor();
    if (!c) return;
    try {
      const r = await api().redisKeys(db(), applied(), type(), c);
      setExtra(e => [...e, ...r.keys]);
      setCursor(r.done ? null : r.cursor);
    } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <div class="db-col">
      <Tabs tabs={TABS} value={tab()} onChange={setTab} right={
        <select class="field field-sm db-auto db-select-7" value={db()} onChange={e => { setDb(Number(e.currentTarget.value)); setSelected(null); }} aria-label="Redis database">
          <For each={Array.from({ length: 16 }, (_, i) => i)}>{i => <option value={i}>db {i}</option>}</For>
        </select>
      } />
      <div class="db-fill">
        <Switch>
          <Match when={tab() === 'connection'}><ConnectionView state={props.state} workspaceId={props.workspaceId} onShowEnv={props.onShowEnv} /></Match>
          <Match when={tab() === 'commands'}>
            <CommandsPanel engine="redis" workspaceId={props.workspaceId} db={String(db())} tables={[]} isLaravel={props.isLaravel} onRunInTerminal={props.onRunInTerminal} />
          </Match>
          <Match when={tab() === 'console'}><RedisConsole workspaceId={props.workspaceId} db={db()} onChanged={refresh} /></Match>
          <Match when={tab() === 'keys'}>
            <div class="db-split">
              <aside class="db-side is-wide" aria-label="Keys">
                <form class="db-side-head" onSubmit={e => { e.preventDefault(); setApplied(pattern() || '*'); }}>
                  <div class="db-row">
                    <div class="db-search db-grow">
                      <SearchIcon />
                      <input class="field field-sm db-mono" value={pattern()} onInput={e => setPattern(e.currentTarget.value)} placeholder="user:* or *session*" spellcheck={false} />
                    </div>
                    <IconButton label="Refresh" onClick={refresh}><RefreshCwIcon /></IconButton>
                    <IconButton label="New key" onClick={() => setDialog('new')}><PlusIcon /></IconButton>
                  </div>
                  <div class="db-row">
                    <select class="field field-sm db-grow" value={type()} onChange={e => setType(e.currentTarget.value)} aria-label="Type">
                      <option value="">All types</option><For each={[...TYPES, 'stream']}>{t => <option>{t}</option>}</For>
                    </select>
                    <Button size="xs" variant="ghost" onClick={() => setDialog('sample')}><SparklesIcon />Sample</Button>
                  </div>
                </form>
                <div class="db-side-list">
                  <Show when={!keys()}><p class="db-loading db-pad-sm"><Spinner />Scanning…</p></Show>
                  <Show when={keys()?.error}>{err => <p class="db-error db-pad-sm">{err().message}</p>}</Show>
                  <For each={all()}>
                    {k => (
                      <button type="button" onClick={() => setSelected(k.key)} class="db-list-item" classList={{ 'is-selected': selected() === k.key }}>
                        <span class={cx('db-key-type', typeClass(k.type))}>{k.type}</span>
                        <span class="db-tree-name truncate" classList={{ 'db-brand': selected() === k.key }}>{k.key}</span>
                        <Show when={k.ttlMs > 0}><ClockIcon class="db-ttl-icon" aria-label="Expires" /></Show>
                      </button>
                    )}
                  </For>
                  <Show when={cursor()}><Button size="xs" variant="ghost" class="db-more" onClick={() => void more()}>Load more</Button></Show>
                  <Show when={keys()?.value && !all().length}><p class="db-hint db-pad-sm">No key matches {applied()}.</p></Show>
                </div>
                <Show when={keys()?.value}>{k => <p class="db-side-foot">{all().length} shown · {k().dbsize} keys in db {db()}</p>}</Show>
              </aside>
              <div class="db-col">
                <Show
                  when={selected() && `${db()}/${selected()}`}
                  keyed
                  fallback={
                    <Empty icon={<KeyRoundIcon />} title="Pick a key" action={<Button size="sm" variant="outline" onClick={() => setDialog('new')}><PlusIcon />New key</Button>}>
                      Search with a pattern like <code>cache:*</code>. Values open in an editor that knows their type.
                    </Empty>
                  }
                >
                  <KeyView workspaceId={props.workspaceId} db={db()} k={selected()!}
                    onGone={() => { setSelected(null); refresh(); }} onRenamed={to => { setSelected(to); refresh(); }} />
                </Show>
              </div>
            </div>
          </Match>
        </Switch>
      </div>
      <Show when={dialog() === 'new'}>
        <NewKey workspaceId={props.workspaceId} db={db()} onClose={() => setDialog(null)} onDone={k => { refresh(); setSelected(k); }} />
      </Show>
      <Show when={dialog() === 'sample'}>
        <SampleDialog engine="redis" workspaceId={props.workspaceId} db={db()} onDone={refresh} onClose={() => setDialog(null)} />
      </Show>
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

function KeyView(props: { workspaceId: string; db: number; k: string; onGone: () => void; onRenamed: (to: string) => void }) {
  const api = () => dbApi(props.workspaceId);
  const value = createAsync(() => settle(redisKeyQuery(props.workspaceId, props.db, props.k)));
  const v = () => value()?.value;
  const [text, setText] = createSignal('');
  const [rows, setRows] = createSignal<string[][]>([]);
  const [dirty, setDirty] = createSignal(false);
  const [ttlOpen, setTtlOpen] = createSignal(false);
  const [renaming, setRenaming] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  createEffect(on(v, x => { if (x) { setText(typeof x.value === 'string' ? x.value : ''); setRows(toRows(x)); setDirty(false); } }));
  const reload = () => revalidate(redisKeyQuery.keyFor(props.workspaceId, props.db, props.k));
  const save = async () => {
    const x = v()!;
    const val = x.type === 'string' ? text() : x.type === 'zset' ? rows().map(([m, s]) => [m, Number(s)]) : x.type === 'hash' ? rows() : rows().map(r => r[0]);
    setSaving(true);
    try { await api().redisSet(props.db, { key: props.k, type: x.type, value: val }); toast.success('Saved'); void reload(); }
    catch (e) { toast.error((e as Error).message); } finally { setSaving(false); }
  };
  const edit = (i: number, j: number, s: string) => { setRows(rs => rs.map((r, a) => (a === i ? r.map((c, b) => (b === j ? s : c)) : r))); setDirty(true); };

  return (
    <Switch fallback={<p class="db-loading db-pad"><Spinner />Loading…</p>}>
      <Match when={value()?.error}>{err => <Empty title="Key not found">{err().message}</Empty>}</Match>
      <Match when={v()}>
        {x => {
          const pair = () => x().type === 'hash' || x().type === 'zset';
          const editable = () => (TYPES as readonly string[]).includes(x().type) && !x().truncated;
          return (
            <div class="db-col">
              <div class="db-key-head">
                <span class={cx('db-key-pill', typeClass(x().type))}>{x().type}</span>
                <code class="db-key-name truncate" title={props.k}>{props.k}</code>
                <Button size="xs" variant="ghost" onClick={() => setTtlOpen(true)}><ClockIcon />{ttlText(x().ttlMs)}</Button>
                <span class="db-hint">{x().type === 'string' ? `${x().length} bytes` : `${x().length} items`}</span>
                <IconButton label="Rename" onClick={() => setRenaming(true)}><PencilIcon /></IconButton>
                <IconButton label="Reload" onClick={() => void reload()}><RefreshCwIcon /></IconButton>
                <IconButton label="Delete key" danger onClick={() => setDeleting(true)}><Trash2Icon /></IconButton>
                <Show when={editable()}>
                  <Button size="xs" onClick={() => void save()} disabled={!dirty() || saving()}><Show when={saving()} fallback={<SaveIcon />}><Spinner /></Show>Save</Button>
                </Show>
              </div>
              <div class="db-scroll db-pad">
                <Show when={x().truncated}>
                  <p class="db-warn">Only the first {x().type === 'string' ? '1 MB' : '1000 items'} are shown, so editing is off for this key.</p>
                </Show>
                <Show when={x().type === 'string'}>
                  <textarea class="field db-mono db-value-text" value={text()} onInput={e => { setText(e.currentTarget.value); setDirty(true); }} readOnly={!editable()} spellcheck={false} />
                </Show>
                <Show when={pair() || x().type === 'list' || x().type === 'set'}>
                  <div class="db-card is-flush">
                    <table class="db-structure db-mono">
                      <thead><tr>
                        <th class="db-rownum">#</th>
                        <th>{x().type === 'hash' ? 'Field' : 'Member'}{x().type === 'list' ? ' (value)' : ''}</th>
                        <Show when={pair()}><th>{x().type === 'zset' ? 'Score' : 'Value'}</th></Show>
                        <th class="db-icon-col" />
                      </tr></thead>
                      <tbody>
                        <Index each={rows()}>
                          {(r, i) => (
                            <tr class="db-hover-row">
                              <td class="db-rownum">{i}</td>
                              <Index each={r()}>
                                {(c, j) => (
                                  <td class="db-edit-td">
                                    <input class="db-edit-input" value={c()} readOnly={!editable()} onInput={e => edit(i, j, e.currentTarget.value)} />
                                  </td>
                                )}
                              </Index>
                              <td class="is-center">
                                <Show when={editable()}>
                                  <IconButton label="Remove" danger onClick={() => { setRows(rs => rs.filter((_, a) => a !== i)); setDirty(true); }}><XIcon /></IconButton>
                                </Show>
                              </td>
                            </tr>
                          )}
                        </Index>
                      </tbody>
                    </table>
                    <Show when={editable()}>
                      <div class="db-table-foot">
                        <Button size="xs" variant="ghost" onClick={() => { setRows(rs => [...rs, pair() ? ['', x().type === 'zset' ? '0' : ''] : ['']]); setDirty(true); }}>
                          <PlusIcon />Add {x().type === 'hash' ? 'field' : 'item'}
                        </Button>
                      </div>
                    </Show>
                  </div>
                </Show>
                <Show when={x().type === 'stream'}><pre class="db-pre is-flat">{JSON.stringify(x().value, null, 2)}</pre></Show>
              </div>
              <Show when={ttlOpen()}>
                <TtlDialog current={x().ttlMs} onClose={() => setTtlOpen(false)} onSave={async s => {
                  await api().redisTtl(props.db, props.k, s); toast.success(s ? `Expires in ${s} s` : 'Expiry removed'); void reload();
                }} />
              </Show>
              <Show when={renaming()}>
                <RenameKey current={props.k} onClose={() => setRenaming(false)} onSave={async to => { await api().redisRename(props.db, props.k, to); props.onRenamed(to); }} />
              </Show>
              <Show when={deleting()}>
                <ConfirmTyped title="Delete this key?" message={props.k} word="delete" action="Delete key"
                  onConfirm={async () => { await api().redisDelete(props.db, [props.k]); toast.success('Key deleted'); props.onGone(); }}
                  onClose={() => setDeleting(false)} />
              </Show>
            </div>
          );
        }}
      </Match>
    </Switch>
  );
}

function TtlDialog(props: { current: number; onClose: () => void; onSave: (s: number | null) => Promise<void> }) {
  const [s, setS] = createSignal(untrack(() => (props.current > 0 ? String(Math.round(props.current / 1000)) : '')));
  const presets = [[60, '1 min'], [600, '10 min'], [3600, '1 h'], [86400, '1 day']] as const;
  const fail = (e: unknown) => toast.error((e as Error).message);
  return (
    <DbModal title="Expiry (TTL)" description="The key is deleted automatically after this many seconds. Empty: never expires." onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={() => props.onSave(null).then(props.onClose, fail)}>Remove expiry</Button>
      <Button size="sm" disabled={!Number(s())} onClick={() => props.onSave(Number(s())).then(props.onClose, fail)}>Set</Button>
    </>}>
      <div class="db-row-wrap is-tight">
        <For each={presets}>{([n, l]) => <Button size="xs" variant="outline" onClick={() => setS(String(n))}>{l}</Button>}</For>
      </div>
      <input class="field field-sm db-mono db-w-40" value={s()} onInput={e => setS(e.currentTarget.value.replace(/\D/g, ''))} placeholder="seconds" aria-label="Seconds" />
    </DbModal>
  );
}

function RenameKey(props: { current: string; onClose: () => void; onSave: (to: string) => Promise<void> }) {
  const [to, setTo] = createSignal(untrack(() => props.current));
  const [error, setError] = createSignal<string | null>(null);
  return (
    <DbModal title="Rename key" onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" disabled={!to() || to() === props.current} onClick={() => props.onSave(to()).then(props.onClose).catch(e => setError((e as Error).message))}>Rename</Button>
    </>}>
      <input class="field db-mono" value={to()} onInput={e => setTo(e.currentTarget.value)} aria-label="New name" />
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

function NewKey(props: { workspaceId: string; db: number; onClose: () => void; onDone: (k: string) => void }) {
  const [key, setKey] = createSignal('');
  const [type, setType] = createSignal<KeyType>('string');
  const [value, setValue] = createSignal('');
  const [ttl, setTtl] = createSignal('');
  const [error, setError] = createSignal<string | null>(null);
  const hint = () => ({ string: 'The value', hash: 'One field=value per line', list: 'One item per line', set: 'One member per line', zset: 'One "score member" per line' }[type()]);
  const save = async () => {
    const t = type();
    const lines = value().split('\n').map(l => l.trim()).filter(Boolean);
    const v = t === 'string' ? value()
      : t === 'hash' ? lines.map(l => { const i = l.indexOf('='); return i < 0 ? [l, ''] : [l.slice(0, i), l.slice(i + 1)]; })
      : t === 'zset' ? lines.map(l => { const [s, ...m] = l.split(/\s+/); return [m.join(' '), Number(s)]; }) : lines;
    try {
      await dbApi(props.workspaceId).redisSet(props.db, { key: key(), type: t, value: v, ttlSeconds: Number(ttl()) || null, create: true });
      toast.success(`${key()} created`); props.onDone(key()); props.onClose();
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <DbModal title="New key" onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" disabled={!key()} onClick={save}>Create</Button>
    </>}>
      <Field label="Key"><input class="field field-sm db-mono" value={key()} onInput={e => setKey(e.currentTarget.value)} placeholder="user:42" /></Field>
      <Field label="Type">
        <div class="db-row-wrap is-tight">
          <For each={TYPES}>{t => <Button size="xs" variant={type() === t ? 'primary' : 'outline'} onClick={() => setType(t)}>{t}</Button>}</For>
        </div>
      </Field>
      <Field label={hint()}>
        <textarea class="field db-mono" value={value()} onInput={e => setValue(e.currentTarget.value)} rows={5} spellcheck={false}
          placeholder={type() === 'hash' ? 'name=Ada\nemail=ada@example.com' : type() === 'zset' ? '100 alice\n80 bob' : ''} />
      </Field>
      <Field label="Expires after (seconds, optional)">
        <input class="field field-sm db-mono db-w-40" value={ttl()} onInput={e => setTtl(e.currentTarget.value.replace(/\D/g, ''))} />
      </Field>
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

const READS = /^(get|hget|hgetall|lrange|smembers|zrange|type|ttl|pttl|exists|keys|scan|info|dbsize|strlen|llen|scard|zcard|hlen|ping|echo|time|config|client|slowlog|memory|object|dump)\b/i;

/** A small redis-cli: type a command, see the reply, arrow keys walk the history. */
function RedisConsole(props: { workspaceId: string; db: number; onChanged: () => void }) {
  const [lines, setLines] = createSignal<{ cmd: string; out: string; error?: boolean }[]>([]);
  const [input, setInput] = createSignal('');
  const [running, setRunning] = createSignal(false);
  let past: string[] = [];
  let pos = 0;
  let end!: HTMLDivElement;
  createEffect(on(lines, () => end.scrollIntoView({ block: 'end' }), { defer: true }));
  const run = async () => {
    const cmd = input().trim();
    if (!cmd || running()) return;
    past = [...past.filter(c => c !== cmd), cmd];
    pos = past.length;
    setInput(''); setRunning(true);
    try {
      const r = await dbApi(props.workspaceId).redisCommand(props.db, cmd);
      setLines(l => [...l, { cmd, out: format(r.reply) }]);
      if (!READS.test(cmd)) props.onChanged();
    } catch (e) {
      setLines(l => [...l, { cmd, out: (e as Error).message, error: true }]);
    } finally { setRunning(false); }
  };
  return (
    <div class="db-col db-console">
      <div class="db-scroll-y db-pad">
        <Show when={!lines().length}>
          <p class="db-hint db-sans">
            Commands run on db {props.db}. Try <code>INFO memory</code>, <code>HGETALL user:1</code> or <code>ZRANGE leaderboard 0 -1 WITHSCORES</code>. ↑ and ↓ walk the history.
          </p>
        </Show>
        <For each={lines()}>
          {l => (
            <div class="db-console-entry">
              <div class="db-strong"><span class="db-brand">{props.db}&gt;</span> {l.cmd}</div>
              <pre class="db-console-out" classList={{ 'danger-text': l.error }}>{l.out}</pre>
            </div>
          )}
        </For>
        <div ref={end} />
      </div>
      <form class="db-console-form" onSubmit={e => { e.preventDefault(); void run(); }}>
        <span class="db-brand db-strong">{props.db}&gt;</span>
        <input
          ref={el => queueMicrotask(() => el.focus())} value={input()} onInput={e => setInput(e.currentTarget.value)} spellcheck={false}
          aria-label="Redis command" class="db-console-input"
          onKeyDown={e => {
            if (e.key === 'ArrowUp' && pos > 0) { e.preventDefault(); pos--; setInput(past[pos] ?? ''); }
            if (e.key === 'ArrowDown') { e.preventDefault(); pos = Math.min(past.length, pos + 1); setInput(past[pos] ?? ''); }
          }}
        />
        <Show when={running()}><Spinner class="helper" /></Show>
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
