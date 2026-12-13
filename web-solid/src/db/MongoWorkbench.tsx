// MongoDB: collections, documents as JSON, find with filter/sort/limit, indexes, commands.
import { createAsync, revalidate } from '@solidjs/router';
import {
  ChevronLeftIcon, ChevronRightIcon, DownloadIcon, FileJsonIcon, FileUpIcon, FolderIcon, Link2Icon, PencilIcon, PlayIcon, PlusIcon, RefreshCwIcon,
  SparklesIcon, Trash2Icon, Wand2Icon, ZapIcon,
} from 'lucide-solid';
import { createEffect, createMemo, createSignal, For, Match, on, Show, Switch, untrack } from 'solid-js';
import { Button, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tooltip, toast } from '@/components/ui';
import { CodeEditor } from '../CodeEditor';
import { editorPrefs } from '../prefs';
import { dbApi, download, formatBytes, type EngineState, type MongoCollection } from './api';
import { mongoFindQuery, mongoSchemaQuery, settle } from './queries';
import { ConfirmTyped, DbModal, Empty, Field, IconButton, iconButtonClass, pickFile, Spinner, Tabs, Check, type TabDef } from './ui';
import { CommandsPanel, MockDialog, SampleDialog } from './shared';
import { ConnectionView } from './ConnectionView';

type Tab = 'documents' | 'indexes' | 'console' | 'commands' | 'connection';
type Dialog = null | 'mock' | 'sample' | 'new' | 'import';

const TABS: TabDef<Tab>[] = [
  { id: 'documents', label: 'Documents', icon: <FileJsonIcon /> },
  { id: 'indexes', label: 'Indexes', icon: <ZapIcon /> },
  { id: 'console', label: 'Command', icon: <PlayIcon /> },
  { id: 'commands', label: 'Commands', icon: <ZapIcon /> },
  { id: 'connection', label: 'Connection', icon: <Link2Icon /> },
];

export function MongoWorkbench(props: {
  state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const api = () => dbApi(props.workspaceId);
  const schema = createAsync(() => settle(mongoSchemaQuery(props.workspaceId)));
  const [db, setDb] = createSignal('app');
  const [coll, setColl] = createSignal<string | null>(null);
  const [tab, setTab] = createSignal<Tab>('documents');
  const [dialog, setDialog] = createSignal<Dialog>(null);
  const [dropping, setDropping] = createSignal<string | null>(null);
  const databases = () => schema()?.value?.databases;
  const database = createMemo(() => databases()?.find(d => d.name === db()) ?? databases()?.[0]);
  const dbName = () => database()?.name ?? 'app';
  const collections = (): MongoCollection[] => database()?.collections ?? [];
  const current = createMemo(() => collections().find(c => c.name === coll()) ?? null);
  const refresh = () => revalidate([mongoSchemaQuery.key, mongoFindQuery.key]);
  createEffect(on([schema, db], ([s]) => {
    if (!s?.value) return;
    const name = untrack(coll);
    if (!name || !collections().some(c => c.name === name)) setColl(collections()[0]?.name ?? null);
  }));

  return (
    <div class="db-split">
      <aside class="db-side" aria-label="Collections">
        <div class="db-side-head is-row">
          <select class="field field-sm db-mono db-grow" value={dbName()} onChange={e => { setDb(e.currentTarget.value); setColl(null); }} aria-label="Database">
            <For each={databases() ?? [{ name: 'app' }]}>{d => <option>{d.name}</option>}</For>
          </select>
          <IconButton label="Refresh" onClick={refresh}><RefreshCwIcon /></IconButton>
          <Menu placement="bottom-end">
            <Tooltip content="Add or import"><MenuTrigger class={iconButtonClass()} aria-label="Add or import"><PlusIcon /></MenuTrigger></Tooltip>
            <MenuContent class="db-menu-wide">
              <MenuItem onSelect={() => setDialog('new')}><FolderIcon />New collection…</MenuItem>
              <MenuItem onSelect={() => setDialog('mock')} disabled={!collections().length}><Wand2Icon />Mock documents…</MenuItem>
              <MenuItem onSelect={() => setDialog('sample')}><SparklesIcon />Load sample data…</MenuItem>
              <MenuSeparator />
              <MenuItem onSelect={() => setDialog('import')}><FileUpIcon />Import JSON…</MenuItem>
            </MenuContent>
          </Menu>
        </div>
        <div class="db-side-list">
          <Show when={!schema()}><p class="db-loading db-pad-sm"><Spinner />Loading…</p></Show>
          <Show when={schema()?.error}>{err => <p class="db-error db-pad-sm">{err().message}</p>}</Show>
          <For each={collections()}>
            {c => (
              <button type="button" onClick={() => setColl(c.name)} class="db-list-item" classList={{ 'is-active': coll() === c.name }}>
                <FolderIcon class="db-tree-icon" />
                <span class="db-tree-name truncate">{c.name}</span>
                <span class="db-count-badge">{c.count}</span>
              </button>
            )}
          </For>
          <Show when={schema() && !collections().length}><p class="db-hint db-pad-sm">No collection yet.</p></Show>
        </div>
        <Show when={collections().length > 0}>
          <p class="db-side-foot">{collections().length} collections · {formatBytes(collections().reduce((n, c) => n + (c.sizeBytes ?? 0), 0))}</p>
        </Show>
      </aside>
      <div class="db-col">
        <Tabs tabs={TABS} value={tab()} onChange={setTab} right={
          <Show when={tab() === 'documents' && current()}>
            {c => (
              <>
                <Button size="xs" variant="outline" onClick={() => setDialog('mock')}><Wand2Icon />Mock data</Button>
                <Button size="xs" variant="ghost" onClick={() => download(api().mongoExportUrl(dbName(), c().name)).catch(e => toast.error((e as Error).message))}>
                  <DownloadIcon />Export
                </Button>
                <IconButton label={`Drop ${c().name}`} danger onClick={() => setDropping(c().name)}><Trash2Icon /></IconButton>
              </>
            )}
          </Show>
        } />
        <div class="db-fill">
          <Switch>
            <Match when={tab() === 'connection'}><ConnectionView state={props.state} workspaceId={props.workspaceId} onShowEnv={props.onShowEnv} /></Match>
            <Match when={tab() === 'commands'}>
              <CommandsPanel engine="mongo" workspaceId={props.workspaceId} db={dbName()} tables={collections().map(c => c.name)} isLaravel={props.isLaravel} onRunInTerminal={props.onRunInTerminal} />
            </Match>
            <Match when={tab() === 'console'}><MongoConsole workspaceId={props.workspaceId} db={dbName()} /></Match>
            <Match when={!current() && schema()}>
              <Empty icon={<FileJsonIcon />} title="No collections yet" action={
                <div class="db-row-wrap is-center">
                  <Button size="sm" onClick={() => setDialog('new')}><PlusIcon />New collection</Button>
                  <Button size="sm" variant="outline" onClick={() => setDialog('sample')}><SparklesIcon />Load sample data</Button>
                </div>
              }>Collections are created when you insert the first document, or here.</Empty>
            </Match>
            <Match when={tab() === 'documents' && current() && `${dbName()}/${current()!.name}`} keyed>
              <Documents workspaceId={props.workspaceId} db={dbName()} collection={current()!.name} onChanged={refresh} />
            </Match>
            <Match when={tab() === 'indexes' && current()}>
              {c => <Indexes workspaceId={props.workspaceId} db={dbName()} collection={c().name} indexes={c().indexes} onChanged={refresh} />}
            </Match>
          </Switch>
        </div>
      </div>
      <Switch>
        <Match when={dialog() === 'mock'}>
          <MockDialog engine="mongo" workspaceId={props.workspaceId} db={dbName()} tables={collections().map(c => c.name)} initial={coll() ?? undefined} onDone={refresh} onClose={() => setDialog(null)} />
        </Match>
        <Match when={dialog() === 'sample'}>
          <SampleDialog engine="mongo" workspaceId={props.workspaceId} db={dbName()} onDone={refresh} onClose={() => setDialog(null)} />
        </Match>
        <Match when={dialog() === 'new'}>
          <NewCollection onClose={() => setDialog(null)} onSave={async n => { await api().mongoCreateCollection(dbName(), n); refresh(); setColl(n); }} />
        </Match>
        <Match when={dialog() === 'import'}>
          <MongoImport workspaceId={props.workspaceId} db={dbName()} initial={coll() ?? ''} onDone={refresh} onClose={() => setDialog(null)} />
        </Match>
      </Switch>
      <Show when={dropping()}>
        {name => (
          <ConfirmTyped title={`Drop ${name()}?`} message="The collection and every document in it are deleted." word={name()} action="Drop collection"
            onConfirm={async () => { const n = name(); await api().mongoDropCollection(dbName(), n); toast.success(`${n} dropped`); refresh(); }}
            onClose={() => setDropping(null)} />
        )}
      </Show>
    </div>
  );
}

function Documents(props: { workspaceId: string; db: string; collection: string; onChanged: () => void }) {
  const api = () => dbApi(props.workspaceId);
  const [filter, setFilter] = createSignal('');
  const [sort, setSort] = createSignal('');
  const [applied, setApplied] = createSignal({ filter: '', sort: '' });
  const [limit, setLimit] = createSignal(20);
  const [skip, setSkip] = createSignal(0);
  const [editing, setEditing] = createSignal<{ id: unknown; text: string } | null>(null);
  // `undefined` means no confirmation is open; ids can be anything else, null included.
  const [deleting, setDeleting] = createSignal<{ id: unknown } | null>(null);
  const [fetching, setFetching] = createSignal(false);
  const found = createAsync(async () => {
    const args = { db: props.db, collection: props.collection, ...applied(), limit: limit(), skip: skip() };
    setFetching(true);
    try { return await settle(mongoFindQuery(props.workspaceId, args)); } finally { setFetching(false); }
  });
  const data = () => found.latest?.value;
  const reload = () => { void revalidate(mongoFindQuery.key); props.onChanged(); };
  const total = () => data()?.total ?? 0;
  const copy = (d: unknown) => navigator.clipboard?.writeText(JSON.stringify(d, null, 2));

  return (
    <div class="db-col">
      <form class="db-find" onSubmit={e => { e.preventDefault(); setSkip(0); setApplied({ filter: filter(), sort: sort() }); }}>
        <div class="db-row">
          <span class="db-find-label">Filter</span>
          <input class="field field-sm db-mono db-grow" value={filter()} onInput={e => setFilter(e.currentTarget.value)}
            placeholder='{ "status": "paid", "total": { "$gt": 100 } }' spellcheck={false} />
          <Button size="sm" type="submit"><PlayIcon class="db-filled" />Find</Button>
          <Button size="sm" variant="outline" onClick={() => setEditing({ id: undefined, text: '{\n  \n}' })}><PlusIcon />Insert</Button>
        </div>
        <div class="db-row">
          <span class="db-find-label">Sort</span>
          <input class="field field-sm db-mono db-w-64" value={sort()} onInput={e => setSort(e.currentTarget.value)} placeholder='{ "_id": -1 }' spellcheck={false} />
          <span class="db-find-label is-gap">Limit</span>
          <select class="field field-sm db-auto" value={limit()} onChange={e => { setLimit(Number(e.currentTarget.value)); setSkip(0); }}>
            <For each={[10, 20, 50, 100, 500]}>{n => <option value={n}>{n}</option>}</For>
          </select>
          <span class="db-spacer" />
          <Show when={fetching()}><Spinner class="helper" /></Show>
          <span class="muted db-num db-xs">{total() ? `${skip() + 1}–${Math.min(total(), skip() + limit())} of ${total()}` : '0 documents'}</span>
          <IconButton label="Previous" disabled={skip() === 0} onClick={() => setSkip(s => Math.max(0, s - limit()))}><ChevronLeftIcon /></IconButton>
          <IconButton label="Next" disabled={skip() + limit() >= total()} onClick={() => setSkip(s => s + limit())}><ChevronRightIcon /></IconButton>
        </div>
      </form>
      <div class="db-scroll-y db-pad-xs">
        <Show when={found.latest?.error}>{err => <p class="db-error db-pad-sm">{err().message}</p>}</Show>
        <div class="db-stack">
          <For each={data()?.documents ?? []}>
            {d => (
              <div class="db-card db-doc">
                <div class="db-doc-actions">
                  <IconButton label="Edit document" onClick={() => setEditing({ id: d._id, text: JSON.stringify(d, null, 2) })}><PencilIcon /></IconButton>
                  <IconButton label="Copy JSON" onClick={() => copy(d)}><FileJsonIcon /></IconButton>
                  <IconButton label="Delete document" danger onClick={() => setDeleting({ id: d._id })}><Trash2Icon /></IconButton>
                </div>
                <JsonView value={d} />
              </div>
            )}
          </For>
        </div>
        <Show when={data() && !data()!.documents.length}>
          <p class="db-hint db-pad-lg is-center">{applied().filter ? 'No document matches.' : 'Empty collection. Insert a document or generate mock data.'}</p>
        </Show>
      </div>
      <Show when={editing()}>
        {e => (
          <DocEditor
            title={e().id === undefined ? `Insert into ${props.collection}` : 'Edit document'} initial={e().text} onClose={() => setEditing(null)}
            onSave={async text => {
              const id = e().id;
              if (id === undefined) await api().mongoInsert(props.db, props.collection, text);
              else await api().mongoReplace(props.db, props.collection, id, text);
              toast.success(id === undefined ? 'Inserted' : 'Saved');
              reload();
            }}
          />
        )}
      </Show>
      <Show when={deleting()}>
        {x => (
          <ConfirmTyped title="Delete this document?" message={`_id ${JSON.stringify(x().id)}`} word="delete" action="Delete"
            onConfirm={async () => {
              try { await api().mongoDelete(props.db, props.collection, [x().id]); toast.success('Document deleted'); reload(); }
              catch (err) { toast.error((err as Error).message); throw err; }
            }}
            onClose={() => setDeleting(null)} />
        )}
      </Show>
    </div>
  );
}

const escapeHtml = (s: string) => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));

/** Pretty JSON with the editor's syntax colours. */
function JsonView(props: { value: unknown }) {
  const html = createMemo(() => escapeHtml(JSON.stringify(props.value, null, 2) ?? '').replace(
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g,
    (m, str, colon, kw, num) => str
      ? colon ? `<span class="syn-key">${str}</span>${colon}` : `<span class="syn-string">${str}</span>`
      : kw ? `<span class="syn-keyword">${m}</span>` : num ? `<span class="syn-number">${m}</span>` : m,
  ));
  return <pre class="db-json" innerHTML={html()} />;
}

function DocEditor(props: { title: string; initial: string; onClose: () => void; onSave: (text: string) => Promise<void> }) {
  const [text, setText] = createSignal(untrack(() => props.initial));
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  const save = async () => {
    setPending(true); setError(null);
    try { await props.onSave(text()); props.onClose(); } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal title={props.title} wide onClose={props.onClose} description='Extended JSON: write ids as {"$oid": "…"} and dates as {"$date": "2025-01-31T10:00:00Z"}.'
      footer={<>
        <Show when={error()}><p class="db-error db-footer-error truncate" title={error()!}>{error()}</p></Show>
        <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" onClick={save} disabled={pending()}><Show when={pending()}><Spinner /></Show>Save</Button>
      </>}>
      <div class="db-editor-box">
        <CodeEditor fileKey="mongo-doc" value={text()} mode="javascript" onChange={setText} onRun={() => void save()}
          fontSize={editorPrefs().fontSize} wrap={editorPrefs().wrap} />
      </div>
    </DbModal>
  );
}

function Indexes(props: {
  workspaceId: string; db: string; collection: string; indexes: MongoCollection['indexes']; onChanged: () => void;
}) {
  const api = () => dbApi(props.workspaceId);
  const [keys, setKeys] = createSignal('{ "email": 1 }');
  const [unique, setUnique] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const add = async () => {
    setAdding(true);
    try { await api().mongoCreateIndex(props.db, props.collection, keys(), unique()); toast.success('Index created'); props.onChanged(); }
    catch (e) { toast.error((e as Error).message); } finally { setAdding(false); }
  };
  const drop = (n: string) => api().mongoDropIndex(props.db, props.collection, n)
    .then(() => { toast.success('Index dropped'); props.onChanged(); })
    .catch(e => toast.error((e as Error).message));
  return (
    <div class="db-page is-full">
      <form class="db-row-wrap" onSubmit={e => { e.preventDefault(); void add(); }}>
        <input class="field field-sm db-mono db-w-72" value={keys()} onInput={e => setKeys(e.currentTarget.value)} spellcheck={false} aria-label="Index keys" />
        <Check checked={unique()} onChange={setUnique}>Unique</Check>
        <Button size="sm" type="submit" disabled={adding()}><PlusIcon />Create index</Button>
      </form>
      <div class="db-card is-flush">
        <For each={props.indexes}>
          {i => (
            <div class="db-list-row">
              <span class="db-mono db-strong truncate db-grow">{i.name}</span>
              <code class="muted db-xs">{JSON.stringify(i.keys)}</code>
              <Show when={i.unique}><span class="db-badge">unique</span></Show>
              <Show when={i.name !== '_id_'}><IconButton label={`Drop ${i.name}`} danger onClick={() => void drop(i.name)}><Trash2Icon /></IconButton></Show>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

function MongoConsole(props: { workspaceId: string; db: string }) {
  const [text, setText] = createSignal('{ "dbStats": 1 }');
  const [pending, setPending] = createSignal(false);
  const [reply, setReply] = createSignal<{ value: unknown } | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const run = async () => {
    if (pending()) return;
    setPending(true); setError(null);
    try { setReply({ value: (await dbApi(props.workspaceId).mongoCommand(props.db, text())).reply }); }
    catch (e) { setReply(null); setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <div class="db-col">
      <div class="db-toolbar">
        <Button size="xs" class="db-btn-7" onClick={() => void run()} disabled={pending()}>
          <Show when={pending()} fallback={<PlayIcon class="db-filled" />}><Spinner /></Show>Run command
        </Button>
        <span class="db-hint">db.runCommand() on <code>{props.db}</code>, e.g. {'{ "count": "users", "query": { } }'}</span>
      </div>
      <div class="db-console-editor">
        <CodeEditor fileKey="mongo-cmd" value={text()} mode="javascript" onChange={setText} onRun={() => void run()}
          fontSize={editorPrefs().fontSize} wrap={editorPrefs().wrap} />
      </div>
      <div class="db-scroll">
        <Show when={error()}><p class="db-error db-pad is-mono">{error()}</p></Show>
        <Show when={reply()}>{r => <JsonView value={r().value} />}</Show>
      </div>
    </div>
  );
}

function NewCollection(props: { onClose: () => void; onSave: (n: string) => Promise<void> }) {
  const [name, setName] = createSignal('');
  const [error, setError] = createSignal<string | null>(null);
  return (
    <DbModal title="New collection" onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" disabled={!name().trim()} onClick={() => props.onSave(name().trim()).then(props.onClose).catch(e => setError((e as Error).message))}>Create</Button>
    </>}>
      <input class="field db-mono" value={name()} onInput={e => setName(e.currentTarget.value)} placeholder="events" aria-label="Collection name" />
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

function MongoImport(props: { workspaceId: string; db: string; initial: string; onDone: () => void; onClose: () => void }) {
  const [file, setFile] = createSignal<{ name: string; text: string } | null>(null);
  const [coll, setColl] = createSignal(untrack(() => props.initial));
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const go = async () => {
    setPending(true); setError(null);
    try {
      const r = await dbApi(props.workspaceId).mongoImport(props.db, coll(), file()!.text);
      toast.success(`${r.inserted} documents imported into ${coll()}`); props.onDone(); props.onClose();
    } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  const choose = () => pickFile('.json,.ndjson,.jsonl')
    .then(f => { if (f) { setFile(f); if (!coll()) setColl(f.name.replace(/\.(nd)?jsonl?$/, '')); } })
    .catch(e => setError((e as Error).message));
  return (
    <DbModal title="Import JSON" description="A JSON array of documents, or one document per line (mongoexport). The collection is created if needed." onClose={props.onClose}
      footer={<>
        <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" disabled={!file() || !coll().trim() || pending()} onClick={go}><Show when={pending()} fallback={<FileUpIcon />}><Spinner /></Show>Import</Button>
      </>}>
      <Button variant="outline" size="sm" class="db-fit" onClick={() => void choose()}><FileUpIcon />{file()?.name ?? 'Choose a .json file'}</Button>
      <Field label="Into collection"><input class="field field-sm db-mono" value={coll()} onInput={e => setColl(e.currentTarget.value)} /></Field>
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}
