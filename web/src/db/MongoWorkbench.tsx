// MongoDB: collections, documents as JSON, find with filter/sort/limit, indexes, commands.
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ChevronLeft, ChevronRight, Download, FileJson, FileUp, Folder, Link2, Loader2, Pencil, Play, Plus, RefreshCw, Sparkles, Trash2, Wand2, Zap,
} from 'lucide-react';
import { CodeEditor } from '../CodeEditor';
import { useEditorPrefs } from '../prefs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { dbApi, download, formatBytes, type DbApi, type EngineState } from './api';
import { ConfirmTyped, Empty, Field, IconButton, Modal, pickFile, selectClass, Tabs } from './ui';
import { CommandsPanel, MockDialog, SampleDialog } from './shared';
import { ConnectionView } from './ConnectionView';

type Tab = 'documents' | 'indexes' | 'console' | 'commands' | 'connection';

export function MongoWorkbench({ state, workspaceId, isLaravel, onRunInTerminal, onShowEnv }: {
  state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const api = useMemo(() => dbApi(workspaceId), [workspaceId]);
  const qc = useQueryClient();
  const schemaKey = ['db-mongo', workspaceId];
  const schema = useQuery({ queryKey: schemaKey, queryFn: api.mongoSchema });
  const [db, setDb] = useState('app');
  const [coll, setColl] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('documents');
  const [dialog, setDialog] = useState<null | 'mock' | 'sample' | 'new' | 'import'>(null);
  const [dropping, setDropping] = useState<string | null>(null);
  const database = schema.data?.databases.find(d => d.name === db) ?? schema.data?.databases[0];
  const collections = database?.collections ?? [];
  const current = collections.find(c => c.name === coll) ?? null;
  const refresh = () => { qc.invalidateQueries({ queryKey: schemaKey }); qc.invalidateQueries({ queryKey: ['db-mongo-find', workspaceId] }); };
  useEffect(() => { if (schema.data && (!coll || !collections.some(c => c.name === coll))) setColl(collections[0]?.name ?? null); }, [schema.data, db]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabs = [
    { id: 'documents' as const, label: 'Documents', icon: <FileJson /> },
    { id: 'indexes' as const, label: 'Indexes', icon: <Zap /> },
    { id: 'console' as const, label: 'Command', icon: <Play /> },
    { id: 'commands' as const, label: 'Commands', icon: <Zap /> },
    { id: 'connection' as const, label: 'Connection', icon: <Link2 /> },
  ];

  return (
    <div className="flex h-full min-h-0">
      <aside className="bg-chrome flex w-60 shrink-0 flex-col border-r" aria-label="Collections">
        <div className="flex items-center gap-1 border-b p-2">
          <select className={cn(selectClass, 'min-w-0 flex-1 font-mono')} value={database?.name ?? db} onChange={e => { setDb(e.target.value); setColl(null); }} aria-label="Database">
            {(schema.data?.databases ?? [{ name: 'app' }]).map(d => <option key={d.name}>{d.name}</option>)}
          </select>
          <IconButton label="Refresh" onClick={refresh}><RefreshCw /></IconButton>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><span><IconButton label="Add or import"><Plus /></IconButton></span></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuItem onSelect={() => setDialog('new')}><Folder />New collection…</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog('mock')} disabled={!collections.length}><Wand2 />Mock documents…</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog('sample')}><Sparkles />Load sample data…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setDialog('import')}><FileUp />Import JSON…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {schema.isLoading && <p className="text-helper flex items-center gap-2 px-3 py-2 text-xs"><Loader2 className="size-3.5 animate-spin" />Loading…</p>}
          {schema.error && <p className="text-destructive px-3 py-2 text-xs">{schema.error.message}</p>}
          {collections.map(c => (
            <button key={c.name} type="button" onClick={() => setColl(c.name)}
              className={cn('flex h-7 w-full items-center gap-2 px-3 text-left', coll === c.name ? 'bg-brand-soft text-brand' : 'hover:bg-layer-hover')}>
              <Folder className="size-3.5 shrink-0 opacity-70" />
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{c.name}</span>
              <span className="text-helper text-[11px] tabular-nums">{c.count}</span>
            </button>
          ))}
          {!schema.isLoading && !collections.length && <p className="text-helper px-3 py-2 text-xs">No collection yet.</p>}
        </div>
        {collections.length > 0 && <p className="text-helper shrink-0 border-t px-3 py-1.5 text-[11px]">{collections.length} collections · {formatBytes(collections.reduce((n, c) => n + (c.sizeBytes ?? 0), 0))}</p>}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <Tabs tabs={tabs} value={tab} onChange={setTab} right={current && tab === 'documents' && (
          <>
            <Button size="xs" variant="outline" onClick={() => setDialog('mock')}><Wand2 />Mock data</Button>
            <Button size="xs" variant="ghost" onClick={() => download(api.mongoExportUrl(database!.name, current.name)).catch(e => toast.error(e.message))}><Download />Export</Button>
            <IconButton label={`Drop ${current.name}`} danger onClick={() => setDropping(current.name)}><Trash2 /></IconButton>
          </>
        )} />
        <div className="min-h-0 flex-1">
          {tab === 'connection' && <ConnectionView state={state} api={api} onShowEnv={onShowEnv} />}
          {tab === 'commands' && <CommandsPanel engine="mongo" api={api} db={database?.name ?? 'app'} tables={collections.map(c => c.name)} isLaravel={isLaravel} onRunInTerminal={onRunInTerminal} />}
          {tab === 'console' && <MongoConsole api={api} db={database?.name ?? 'app'} />}
          {(tab === 'documents' || tab === 'indexes') && !current && !schema.isLoading && (
            <Empty icon={<FileJson />} title="No collections yet" action={<div className="flex gap-2"><Button size="sm" onClick={() => setDialog('new')}><Plus />New collection</Button><Button size="sm" variant="outline" onClick={() => setDialog('sample')}><Sparkles />Load sample data</Button></div>}>
              Collections are created when you insert the first document, or here.
            </Empty>
          )}
          {tab === 'documents' && current && <Documents key={`${db}/${current.name}`} api={api} ws={workspaceId} db={database!.name} collection={current.name} onChanged={refresh} />}
          {tab === 'indexes' && current && <Indexes api={api} db={database!.name} collection={current.name} indexes={current.indexes} onChanged={refresh} />}
        </div>
      </div>
      {dialog === 'mock' && <MockDialog engine="mongo" api={api} db={database?.name ?? 'app'} tables={collections.map(c => c.name)} initial={coll ?? undefined} onDone={refresh} onClose={() => setDialog(null)} />}
      {dialog === 'sample' && <SampleDialog engine="mongo" api={api} db={database?.name ?? 'app'} onDone={refresh} onClose={() => setDialog(null)} />}
      {dialog === 'new' && <NewCollection onClose={() => setDialog(null)} onSave={async n => { await api.mongoCreateCollection(database?.name ?? 'app', n); refresh(); setColl(n); }} />}
      {dialog === 'import' && <MongoImport api={api} db={database?.name ?? 'app'} initial={coll ?? ''} onDone={refresh} onClose={() => setDialog(null)} />}
      {dropping && <ConfirmTyped title={`Drop ${dropping}?`} message="The collection and every document in it are deleted." word={dropping} action="Drop collection"
        onConfirm={async () => { await api.mongoDropCollection(database?.name ?? 'app', dropping); toast.success(`${dropping} dropped`); refresh(); }} onClose={() => setDropping(null)} />}
    </div>
  );
}

function Documents({ api, ws, db, collection, onChanged }: { api: DbApi; ws: string; db: string; collection: string; onChanged: () => void }) {
  const qc = useQueryClient();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState('');
  const [applied, setApplied] = useState({ filter: '', sort: '' });
  const [limit, setLimit] = useState(20);
  const [skip, setSkip] = useState(0);
  const [editing, setEditing] = useState<{ id: unknown; text: string } | null>(null);
  const [deleting, setDeleting] = useState<unknown | null>(null);
  const key = ['db-mongo-find', ws, db, collection, applied, limit, skip];
  const found = useQuery({ queryKey: key, queryFn: () => api.mongoFind({ db, collection, filter: applied.filter, sort: applied.sort, limit, skip }), placeholderData: p => p });
  const reload = () => { qc.invalidateQueries({ queryKey: ['db-mongo-find', ws, db, collection] }); onChanged(); };
  const del = useMutation({ mutationFn: (id: unknown) => api.mongoDelete(db, collection, [id]), onSuccess: () => { toast.success('Document deleted'); reload(); }, onError: e => toast.error(e.message) });
  const total = found.data?.total ?? 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <form className="grid shrink-0 gap-1.5 border-b p-2" onSubmit={e => { e.preventDefault(); setSkip(0); setApplied({ filter, sort }); }}>
        <div className="flex items-center gap-1.5">
          <span className="text-helper w-10 text-xs">Filter</span>
          <Input value={filter} onChange={e => setFilter(e.target.value)} placeholder='{ "status": "paid", "total": { "$gt": 100 } }' className="bg-background h-8 flex-1 font-mono text-[12.5px]" spellCheck={false} />
          <Button size="sm" type="submit" className="h-8"><Play className="fill-current" />Find</Button>
          <Button size="sm" type="button" variant="outline" className="h-8" onClick={() => setEditing({ id: undefined, text: '{\n  \n}' })}><Plus />Insert</Button>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-helper w-10 text-xs">Sort</span>
          <Input value={sort} onChange={e => setSort(e.target.value)} placeholder='{ "_id": -1 }' className="bg-background h-7 w-64 font-mono text-[12px]" spellCheck={false} />
          <span className="text-helper ml-2 text-xs">Limit</span>
          <select className={cn(selectClass, 'h-7')} value={limit} onChange={e => { setLimit(Number(e.target.value)); setSkip(0); }}>{[10, 20, 50, 100, 500].map(n => <option key={n}>{n}</option>)}</select>
          <span className="flex-1" />
          {found.isFetching && <Loader2 className="text-helper size-3.5 animate-spin" />}
          <span className="text-muted-foreground text-xs tabular-nums">{total ? `${skip + 1}–${Math.min(total, skip + limit)} of ${total}` : '0 documents'}</span>
          <IconButton label="Previous" disabled={skip === 0} onClick={() => setSkip(s => Math.max(0, s - limit))}><ChevronLeft /></IconButton>
          <IconButton label="Next" disabled={skip + limit >= total} onClick={() => setSkip(s => s + limit)}><ChevronRight /></IconButton>
        </div>
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {found.error && <p className="text-destructive p-2 text-xs">{found.error.message}</p>}
        <div className="grid gap-2">
          {found.data?.documents.map((d, i) => (
            <div key={i} className="group/d bg-layer relative rounded-(--r-md) border">
              <div className="absolute top-1.5 right-1.5 flex opacity-0 transition-opacity group-hover/d:opacity-100 focus-within:opacity-100">
                <IconButton label="Edit document" onClick={() => setEditing({ id: d._id, text: JSON.stringify(d, null, 2) })}><Pencil /></IconButton>
                <IconButton label="Copy JSON" onClick={() => navigator.clipboard?.writeText(JSON.stringify(d, null, 2))}><FileJson /></IconButton>
                <IconButton label="Delete document" danger onClick={() => setDeleting(d._id)}><Trash2 /></IconButton>
              </div>
              <JsonView value={d} />
            </div>
          ))}
        </div>
        {found.data && !found.data.documents.length && <p className="text-helper p-6 text-center text-xs">{applied.filter ? 'No document matches.' : 'Empty collection. Insert a document or generate mock data.'}</p>}
      </div>
      {editing && (
        <DocEditor
          title={editing.id === undefined ? `Insert into ${collection}` : 'Edit document'} initial={editing.text} onClose={() => setEditing(null)}
          onSave={async text => {
            if (editing.id === undefined) await api.mongoInsert(db, collection, text);
            else await api.mongoReplace(db, collection, editing.id, text);
            toast.success(editing.id === undefined ? 'Inserted' : 'Saved');
            reload();
          }}
        />
      )}
      {deleting !== null && <ConfirmTyped title="Delete this document?" message={`_id ${JSON.stringify(deleting)}`} word="delete" action="Delete"
        onConfirm={() => del.mutateAsync(deleting)} onClose={() => setDeleting(null)} />}
    </div>
  );
}

/** Pretty JSON with the editor's syntax colours. */
function JsonView({ value }: { value: unknown }) {
  const html = useMemo(() => {
    const esc = (s: string) => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
    return esc(JSON.stringify(value, null, 2)).replace(
      /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g,
      (m, str, colon, kw, num) => str
        ? colon ? `<span style="color:var(--syn-function)">${str}</span>${colon}` : `<span style="color:var(--syn-string)">${str}</span>`
        : kw ? `<span style="color:var(--syn-keyword)">${m}</span>` : num ? `<span style="color:var(--syn-number)">${m}</span>` : m,
    );
  }, [value]);
  return <pre className="max-h-72 overflow-auto p-3 font-mono text-[12px] leading-relaxed" dangerouslySetInnerHTML={{ __html: html }} />;
}

function DocEditor({ title, initial, onClose, onSave }: { title: string; initial: string; onClose: () => void; onSave: (text: string) => Promise<void> }) {
  const prefs = useEditorPrefs();
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const save = async () => {
    setPending(true); setError(null);
    try { await onSave(text); onClose(); } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <Modal title={title} wide onClose={onClose} description='Extended JSON: write ids as {"$oid": "…"} and dates as {"$date": "2025-01-31T10:00:00Z"}.'
      footer={<>{error && <p className="text-destructive mr-auto max-w-md truncate text-xs" title={error}>{error}</p>}<Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" onClick={save} disabled={pending}>{pending && <Loader2 className="animate-spin" />}Save</Button></>}>
      <div className="h-80 overflow-hidden rounded-(--r-md) border">
        <CodeEditor fileKey="mongo-doc" value={text} mode="javascript" onChange={setText} onRun={save} fontSize={prefs.fontSize} wrap={prefs.wrap} />
      </div>
    </Modal>
  );
}

function Indexes({ api, db, collection, indexes, onChanged }: { api: DbApi; db: string; collection: string; indexes: { name: string; keys: Record<string, unknown>; unique: boolean }[]; onChanged: () => void }) {
  const [keys, setKeys] = useState('{ "email": 1 }');
  const [unique, setUnique] = useState(false);
  const add = useMutation({ mutationFn: () => api.mongoCreateIndex(db, collection, keys, unique), onSuccess: () => { toast.success('Index created'); onChanged(); }, onError: e => toast.error(e.message) });
  const drop = useMutation({ mutationFn: (n: string) => api.mongoDropIndex(db, collection, n), onSuccess: () => { toast.success('Index dropped'); onChanged(); }, onError: e => toast.error(e.message) });
  return (
    <div className="grid content-start gap-4 p-4">
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); add.mutate(); }}>
        <Input value={keys} onChange={e => setKeys(e.target.value)} className="bg-background h-8 w-72 font-mono text-[12.5px]" spellCheck={false} aria-label="Index keys" />
        <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" className="accent-(--brand)" checked={unique} onChange={e => setUnique(e.target.checked)} />Unique</label>
        <Button size="sm" type="submit" disabled={add.isPending}><Plus />Create index</Button>
      </form>
      <div className="overflow-hidden rounded-(--r-md) border">
        {indexes.map(i => (
          <div key={i.name} className="flex items-center gap-3 border-b px-3 py-2 text-[12.5px] last:border-b-0">
            <span className="min-w-0 flex-1 truncate font-mono font-semibold">{i.name}</span>
            <code className="text-muted-foreground font-mono text-xs">{JSON.stringify(i.keys)}</code>
            {i.unique && <span className="text-muted-foreground rounded-full border px-1.5 font-mono text-[10.5px]">unique</span>}
            {i.name !== '_id_' && <IconButton label={`Drop ${i.name}`} danger onClick={() => drop.mutate(i.name)}><Trash2 /></IconButton>}
          </div>
        ))}
      </div>
    </div>
  );
}

function MongoConsole({ api, db }: { api: DbApi; db: string }) {
  const prefs = useEditorPrefs();
  const [text, setText] = useState('{ "dbStats": 1 }');
  const run = useMutation({ mutationFn: () => api.mongoCommand(db, text) });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-2">
        <Button size="sm" className="h-7" onClick={() => run.mutate()} disabled={run.isPending}>{run.isPending ? <Loader2 className="animate-spin" /> : <Play className="fill-current" />}Run command</Button>
        <span className="text-helper text-xs">db.runCommand() on <code className="font-mono">{db}</code>, e.g. {'{ "count": "users", "query": { } }'}</span>
      </div>
      <div className="h-40 shrink-0 border-b"><CodeEditor fileKey="mongo-cmd" value={text} mode="javascript" onChange={setText} onRun={() => run.mutate()} fontSize={prefs.fontSize} wrap={prefs.wrap} /></div>
      <div className="min-h-0 flex-1 overflow-auto">
        {run.error && <p className="text-destructive p-3 font-mono text-xs">{run.error.message}</p>}
        {run.data && <JsonView value={run.data.reply} />}
      </div>
    </div>
  );
}

function NewCollection({ onClose, onSave }: { onClose: () => void; onSave: (n: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="New collection" onClose={onClose} footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button size="sm" disabled={!name.trim()} onClick={() => onSave(name.trim()).then(onClose).catch(e => setError(e.message))}>Create</Button></>}>
      <Input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="events" className="bg-background h-9 font-mono text-[13px]" />
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

function MongoImport({ api, db, initial, onDone, onClose }: { api: DbApi; db: string; initial: string; onDone: () => void; onClose: () => void }) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [coll, setColl] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setPending(true); setError(null);
    try { const r = await api.mongoImport(db, coll, file!.text); toast.success(`${r.inserted} documents imported into ${coll}`); onDone(); onClose(); }
    catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <Modal title="Import JSON" description="A JSON array of documents, or one document per line (mongoexport). The collection is created if needed." onClose={onClose}
      footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" disabled={!file || !coll.trim() || pending} onClick={go}>{pending ? <Loader2 className="animate-spin" /> : <FileUp />}Import</Button></>}>
      <Button variant="outline" size="sm" className="w-fit" onClick={() => pickFile('.json,.ndjson,.jsonl').then(f => { if (f) { setFile(f); if (!coll) setColl(f.name.replace(/\.(nd)?jsonl?$/, '')); } })}><FileUp />{file ? file.name : 'Choose a .json file'}</Button>
      <Field label="Into collection"><Input value={coll} onChange={e => setColl(e.target.value)} className="bg-background h-8 font-mono text-[12.5px]" /></Field>
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}
