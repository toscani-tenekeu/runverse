// MariaDB, PostgreSQL and SQLite: schema tree, data grid, structure, SQL editor, commands.
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Columns3, Database, Download, Eye, FileUp, Filter as FilterIcon, KeyRound, Link2, Loader2, Pencil,
  Plus, RefreshCw, Search, Sparkles, Table2, Terminal as TerminalIcon, Trash2, Upload, Wand2, X, Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import {
  dbApi, download, formatBytes, type AlterOp, type Column, type ColumnDef, type DbApi, type EngineState, type Filter, type SqlEngine, type Table,
} from './api';
import { cellText, ConfirmTyped, Empty, Field, IconButton, Modal, pickFile, selectClass, Tabs } from './ui';
import { QueryPanel } from './QueryPanel';
import { CommandsPanel, MockDialog, SampleDialog } from './shared';
import { ConnectionView } from './ConnectionView';

type Tab = 'data' | 'structure' | 'query' | 'commands' | 'connection';

const TYPES: Record<SqlEngine, string[]> = {
  mariadb: ['INT', 'BIGINT', 'BIGINT UNSIGNED', 'TINYINT(1)', 'DECIMAL(10,2)', 'DOUBLE', 'VARCHAR(255)', 'CHAR(36)', 'TEXT', 'LONGTEXT', 'DATE', 'DATETIME', 'TIMESTAMP', 'JSON', 'BOOLEAN', "ENUM('a','b')", 'BLOB'],
  postgres: ['integer', 'bigint', 'smallint', 'numeric(10,2)', 'double precision', 'real', 'varchar(255)', 'char(36)', 'text', 'uuid', 'date', 'timestamp', 'timestamptz', 'boolean', 'jsonb', 'bytea'],
  sqlite: ['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC', 'VARCHAR(255)', 'DATETIME', 'BOOLEAN'],
};

export function SqlWorkbench({ engine, state, workspaceId, isLaravel, onRunInTerminal, onShowEnv }: {
  engine: SqlEngine; state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const api = useMemo(() => dbApi(workspaceId), [workspaceId]);
  const qc = useQueryClient();
  const [db, setDb] = useState(engine === 'sqlite' ? 'database.sqlite' : 'app');
  const [table, setTable] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('data');
  const [sql, setSql] = useState('');
  const [dialog, setDialog] = useState<null | 'create' | 'mock' | 'sample' | 'import'>(null);
  const [dropping, setDropping] = useState<Table | null>(null);
  const schemaKey = ['db-schema', workspaceId, engine, db];
  const schema = useQuery({ queryKey: schemaKey, queryFn: () => api.schema(engine, db) });
  const tables = schema.data?.tables ?? [];
  const current = tables.find(t => t.name === table) ?? null;
  const refresh = () => { qc.invalidateQueries({ queryKey: schemaKey }); qc.invalidateQueries({ queryKey: ['db-rows', workspaceId, engine, db] }); };

  // Keep a table selected once there are some.
  useEffect(() => {
    if (!schema.data) return;
    if (!table || !tables.some(t => t.name === table)) setTable(tables[0]?.name ?? null);
  }, [schema.data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!sql && table) setSql(`SELECT * FROM ${quote(engine, table)} LIMIT 100;`);
  }, [table]); // eslint-disable-line react-hooks/exhaustive-deps

  const exportDump = (format: 'sql' | 'csv' | 'json', t?: string) => download(api.exportUrl(engine, db, format, t)).catch(e => toast.error(e.message));

  const tabs = [
    { id: 'data' as const, label: 'Data', icon: <Table2 /> },
    { id: 'structure' as const, label: 'Structure', icon: <Columns3 /> },
    { id: 'query' as const, label: 'SQL', icon: <TerminalIcon /> },
    { id: 'commands' as const, label: 'Commands', icon: <Zap /> },
    { id: 'connection' as const, label: 'Connection', icon: <Link2 /> },
  ];

  return (
    <div className="flex h-full min-h-0">
      <SchemaTree
        engine={engine} db={db} databases={schema.data?.databases ?? []} onDb={d => { setDb(d); setTable(null); setSql(''); }}
        tables={tables} loading={schema.isLoading} error={schema.error?.message} selected={table}
        onSelect={t => { setTable(t); if (tab !== 'structure') setTab('data'); }}
        onRefresh={refresh} onCreate={() => setDialog('create')} onMock={() => setDialog('mock')} onSample={() => setDialog('sample')} onImport={() => setDialog('import')}
        onExport={exportDump} onDrop={t => setDropping(t)}
        onQuery={t => { setSql(`SELECT * FROM ${quote(engine, t)} LIMIT 100;`); setTab('query'); }}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <Tabs tabs={tabs} value={tab} onChange={setTab} right={current && (tab === 'data' || tab === 'structure') && (
          <>
            <span className="text-helper mr-1 hidden truncate text-xs lg:inline">{current.name}{current.type === 'view' ? ' (view)' : ''}</span>
            {current.type === 'table' && <Button size="xs" variant="outline" onClick={() => setDialog('mock')}><Wand2 />Mock data</Button>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button size="xs" variant="ghost"><Download />Export</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => exportDump('csv', current.name)}>{current.name}.csv</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => exportDump('json', current.name)}>{current.name}.json</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => exportDump('sql', current.name)}>{current.name}.sql (structure + data)</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )} />
        <div className="min-h-0 flex-1">
          {tab === 'connection' && <ConnectionView state={state} api={api} onShowEnv={onShowEnv} />}
          {tab === 'commands' && <CommandsPanel engine={engine} api={api} db={db} tables={tables.map(t => t.name)} isLaravel={isLaravel} onRunInTerminal={onRunInTerminal} />}
          {tab === 'query' && <QueryPanel api={api} engine={engine} db={db} ws={workspaceId} text={sql} onText={setSql} onChanged={refresh} />}
          {(tab === 'data' || tab === 'structure') && !current && !schema.isLoading && (
            <Empty icon={<Database />} title={schema.data?.missing ? `${db} does not exist yet` : 'No tables yet'} action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button size="sm" onClick={() => setDialog('create')}><Plus />Create a table</Button>
                <Button size="sm" variant="outline" onClick={() => setDialog('sample')}><Sparkles />Load sample data</Button>
                <Button size="sm" variant="outline" onClick={() => setDialog('import')}><FileUp />Import .sql</Button>
              </div>
            }>Create one, load the sample users/posts/products/orders, or import a dump. {isLaravel && 'Laravel migrations work too: see Commands.'}</Empty>
          )}
          {tab === 'data' && current && <DataGrid key={`${db}/${current.name}`} api={api} ws={workspaceId} engine={engine} db={db} table={current} />}
          {tab === 'structure' && current && <Structure key={`${db}/${current.name}`} api={api} engine={engine} db={db} table={current} onChanged={refresh} onDrop={() => setDropping(current)} onRenamed={n => { setTable(n); refresh(); }} />}
        </div>
      </div>

      {dialog === 'create' && <CreateTable api={api} engine={engine} db={db} onClose={() => setDialog(null)} onDone={n => { refresh(); setTable(n); setTab('structure'); }} />}
      {dialog === 'mock' && <MockDialog engine={engine} api={api} db={db} tables={tables.filter(t => t.type === 'table').map(t => t.name)} initial={table ?? undefined} onDone={refresh} onClose={() => setDialog(null)} />}
      {dialog === 'sample' && <SampleDialog engine={engine} api={api} db={db} onDone={refresh} onClose={() => setDialog(null)} />}
      {dialog === 'import' && <ImportDialog api={api} engine={engine} db={db} tables={tables.filter(t => t.type === 'table').map(t => t.name)} initial={table} onDone={refresh} onClose={() => setDialog(null)} />}
      {dropping && (
        <ConfirmTyped
          title={`Drop ${dropping.type} ${dropping.name}?`} message={dropping.type === 'view' ? 'The view goes away; its tables stay.' : `Every row of ${dropping.name} is deleted with it.`}
          word={dropping.name} action={`Drop ${dropping.type}`}
          onConfirm={async () => { await api.dropTable(engine, db, dropping.name, dropping.type === 'view'); toast.success(`${dropping.name} dropped`); setTable(null); refresh(); }}
          onClose={() => setDropping(null)}
        />
      )}
    </div>
  );
}

export const quote = (engine: SqlEngine, name: string) =>
  engine === 'mariadb' ? `\`${name.replace(/`/g, '``')}\`` : name.split('.').map(p => (/^[a-z_][a-z0-9_]*$/.test(p) ? p : `"${p.replace(/"/g, '""')}"`)).join('.');

// ---- tree ----
function SchemaTree(p: {
  engine: SqlEngine; db: string; databases: string[]; onDb: (d: string) => void; tables: Table[]; loading: boolean; error?: string; selected: string | null;
  onSelect: (t: string) => void; onRefresh: () => void; onCreate: () => void; onMock: () => void; onSample: () => void; onImport: () => void;
  onExport: (f: 'sql' | 'csv' | 'json', t?: string) => void; onDrop: (t: Table) => void; onQuery: (t: string) => void;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [find, setFind] = useState('');
  const list = p.tables.filter(t => t.name.toLowerCase().includes(find.toLowerCase()));
  const toggle = (n: string) => setOpen(o => { const s = new Set(o); if (s.has(n)) s.delete(n); else s.add(n); return s; });
  return (
    <aside className="bg-chrome flex w-60 shrink-0 flex-col border-r" aria-label="Schema">
      <div className="grid gap-1.5 border-b p-2">
        <div className="flex items-center gap-1">
          <select className={cn(selectClass, 'min-w-0 flex-1 font-mono')} value={p.db} onChange={e => p.onDb(e.target.value)} aria-label="Database">
            {[...new Set([p.db, ...p.databases])].map(d => <option key={d} value={d}>{d}</option>)}
          </select>
          <IconButton label="Refresh" onClick={p.onRefresh}><RefreshCw /></IconButton>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><span><IconButton label="Add or import"><Plus /></IconButton></span></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuItem onSelect={p.onCreate}><Table2 />New table…</DropdownMenuItem>
              <DropdownMenuItem onSelect={p.onMock} disabled={!p.tables.length}><Wand2 />Mock data…</DropdownMenuItem>
              <DropdownMenuItem onSelect={p.onSample}><Sparkles />Load sample data…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={p.onImport}><FileUp />Import .sql or .csv…</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => p.onExport('sql')}><Upload />Export database (.sql)</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="relative">
          <Search className="text-helper pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
          <Input value={find} onChange={e => setFind(e.target.value)} placeholder="Find a table" className="bg-background h-7 pl-7 text-xs" />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1 text-(length:--fs-sm)" role="tree">
        {p.loading && <p className="text-helper flex items-center gap-2 px-3 py-2 text-xs"><Loader2 className="size-3.5 animate-spin" />Reading schema…</p>}
        {p.error && <p className="text-destructive px-3 py-2 text-xs">{p.error}</p>}
        {!p.loading && !p.error && !list.length && <p className="text-helper px-3 py-2 text-xs">{find ? 'No match.' : 'No tables.'}</p>}
        {list.map(t => {
          const expanded = open.has(t.name);
          return (
            <div key={t.name}>
              <ContextMenu>
                <ContextMenuTrigger asChild>
                  <div
                    role="treeitem" aria-expanded={expanded} aria-selected={p.selected === t.name}
                    className={cn('group/t flex h-7 cursor-pointer items-center gap-1 pr-2 pl-1.5', p.selected === t.name ? 'bg-brand-soft text-brand' : 'hover:bg-layer-hover')}
                    onClick={() => p.onSelect(t.name)}
                  >
                    <button type="button" className="text-helper rounded-sm p-0.5" aria-label={expanded ? 'Collapse' : 'Expand'} onClick={e => { e.stopPropagation(); toggle(t.name); }}>
                      <ChevronRight className={cn('size-3.5 transition-transform', expanded && 'rotate-90')} />
                    </button>
                    {t.type === 'view' ? <Eye className="size-3.5 shrink-0 opacity-70" /> : <Table2 className="size-3.5 shrink-0 opacity-70" />}
                    <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{t.name}</span>
                    {t.rows !== null && <span className="text-helper text-[11px] tabular-nums">{t.rows < 10000 ? t.rows : `${Math.round(t.rows / 1000)}k`}</span>}
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-52">
                  <ContextMenuItem onSelect={() => p.onSelect(t.name)}><Table2 />Open data</ContextMenuItem>
                  <ContextMenuItem onSelect={() => p.onQuery(t.name)}><TerminalIcon />Query in SQL</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => p.onExport('csv', t.name)}><Download />Export CSV</ContextMenuItem>
                  <ContextMenuItem onSelect={() => p.onExport('json', t.name)}><Download />Export JSON</ContextMenuItem>
                  <ContextMenuItem onSelect={() => p.onExport('sql', t.name)}><Download />Export SQL</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem variant="destructive" onSelect={() => p.onDrop(t)}><Trash2 />Drop {t.type}…</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
              {expanded && (
                <div className="pb-1">
                  {t.columns.map(c => (
                    <div key={c.name} className="flex h-6 items-center gap-1.5 pr-2 pl-9 text-xs" title={`${c.type}${c.nullable ? '' : ' not null'}${c.default !== null ? ` default ${c.default}` : ''}`}>
                      {c.primary ? <KeyRound className="size-3 shrink-0 text-(--warn-fill)" /> : c.fk ? <Link2 className="text-brand size-3 shrink-0" /> : <span className="size-3 shrink-0" />}
                      <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
                      <span className="text-helper truncate font-mono text-[11px]">{c.type.replace('character varying', 'varchar')}</span>
                    </div>
                  ))}
                  {t.indexes.filter(i => !i.primary).map(i => (
                    <div key={i.name} className="text-helper flex h-6 items-center gap-1.5 pr-2 pl-9 text-xs" title={`${i.unique ? 'unique ' : ''}index on ${i.columns.join(', ')}`}>
                      <Zap className="size-3 shrink-0" /><span className="truncate font-mono">{i.name}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {p.tables.length > 0 && <p className="text-helper shrink-0 border-t px-3 py-1.5 text-[11px]">{p.tables.length} table{p.tables.length === 1 ? '' : 's'}{p.tables.some(t => t.sizeBytes) ? ` · ${formatBytes(p.tables.reduce((n, t) => n + (t.sizeBytes ?? 0), 0))}` : ''}</p>}
    </aside>
  );
}

// ---- data grid ----
const OPS = [
  { id: 'contains', label: 'contains' }, { id: '=', label: '=' }, { id: '!=', label: '≠' }, { id: '>', label: '>' }, { id: '<', label: '<' },
  { id: '>=', label: '≥' }, { id: '<=', label: '≤' }, { id: 'starts', label: 'starts with' }, { id: 'null', label: 'is NULL' }, { id: 'notnull', label: 'is not NULL' },
];
const NUMERIC = /int|numeric|decimal|real|double|float|serial|money|number/;

function DataGrid({ api, ws, engine, db, table }: { api: DbApi; ws: string; engine: SqlEngine; db: string; table: Table }) {
  const qc = useQueryClient();
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(50);
  const [sort, setSort] = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [draft, setDraft] = useState<Filter>({ column: table.columns[0]?.name ?? '', op: 'contains', value: '' });
  const [showFilter, setShowFilter] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<{ row: number; col: string; value: string } | null>(null);
  const [rowForm, setRowForm] = useState<{ row: number | null } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const readOnly = table.type === 'view';
  const key = ['db-rows', ws, engine, db, table.name, page, size, sort, filters];
  const rows = useQuery({ queryKey: key, queryFn: () => api.rows(engine, db, table.name, { page, size, sort: sort?.col, dir: sort?.dir, filters }), placeholderData: prev => prev });
  const data = rows.data;
  const cols = data?.columns ?? table.columns;
  const names = data?.names ?? [];
  const at = (r: unknown[], col: string) => r[names.indexOf(col)];
  const keyOf = (r: unknown[]) => Object.fromEntries((data?.key ?? []).map(k => [k, at(r, k)]));
  const reload = () => { setSelected(new Set()); qc.invalidateQueries({ queryKey: ['db-rows', ws, engine, db, table.name] }); qc.invalidateQueries({ queryKey: ['db-schema', ws, engine, db] }); };

  const update = useMutation({
    mutationFn: ({ r, values }: { r: unknown[]; values: Record<string, unknown> }) => api.updateRow(engine, db, table.name, keyOf(r), values),
    onSuccess: () => { setEditing(null); reload(); },
    onError: e => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: (rs: unknown[][]) => api.deleteRows(engine, db, table.name, rs.map(keyOf)),
    onSuccess: r => { toast.success(`${r.affected} row${r.affected === 1 ? '' : 's'} deleted`); reload(); },
    onError: e => toast.error(e.message),
  });

  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / size));
  const toggleSort = (c: string) => { setPage(0); setSort(s => (!s || s.col !== c ? { col: c, dir: 'asc' } : s.dir === 'asc' ? { col: c, dir: 'desc' } : null)); };
  const addFilter = () => { if (!draft.column) return; setFilters(f => [...f, draft]); setDraft(d => ({ ...d, value: '' })); setPage(0); };
  const commitEdit = () => {
    if (!editing || !data) return;
    const r = data.rows[editing.row];
    if (cellText(at(r, editing.col)) === editing.value) return setEditing(null);
    update.mutate({ r, values: { [editing.col]: editing.value } });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1.5">
        {!readOnly && <Button size="xs" onClick={() => setRowForm({ row: null })}><Plus />Add row</Button>}
        {!readOnly && selected.size > 0 && <Button size="xs" variant="destructive" onClick={() => setConfirmDelete(true)} disabled={remove.isPending}><Trash2 />Delete {selected.size}</Button>}
        <Button size="xs" variant={showFilter || filters.length ? 'secondary' : 'ghost'} onClick={() => setShowFilter(s => !s)}><FilterIcon />Filter{filters.length ? ` (${filters.length})` : ''}</Button>
        {filters.map((f, i) => (
          <span key={i} className="bg-brand-soft text-brand inline-flex h-6 items-center gap-1 rounded-full pr-1 pl-2.5 font-mono text-[11.5px]">
            {f.column} {OPS.find(o => o.id === f.op)?.label} {f.op === 'null' || f.op === 'notnull' ? '' : `"${f.value}"`}
            <button type="button" aria-label="Remove filter" className="hover:bg-brand/20 rounded-full p-0.5" onClick={() => { setFilters(fs => fs.filter((_, j) => j !== i)); setPage(0); }}><X className="size-3" /></button>
          </span>
        ))}
        <span className="flex-1" />
        {rows.isFetching && <Loader2 className="text-helper size-3.5 animate-spin" />}
        <IconButton label="Reload" onClick={reload}><RefreshCw /></IconButton>
      </div>
      {showFilter && (
        <form className="bg-layer flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1.5" onSubmit={e => { e.preventDefault(); addFilter(); }}>
          <select className={cn(selectClass, 'h-7 font-mono')} value={draft.column} onChange={e => setDraft(d => ({ ...d, column: e.target.value }))}>{cols.map(c => <option key={c.name}>{c.name}</option>)}</select>
          <select className={cn(selectClass, 'h-7')} value={draft.op} onChange={e => setDraft(d => ({ ...d, op: e.target.value }))}>{OPS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}</select>
          {draft.op !== 'null' && draft.op !== 'notnull' && <Input value={draft.value ?? ''} onChange={e => setDraft(d => ({ ...d, value: e.target.value }))} placeholder="value" className="bg-background h-7 w-48 font-mono text-xs" />}
          <Button size="xs" type="submit">Apply</Button>
        </form>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {rows.error && <p className="text-destructive p-3 text-xs">{rows.error.message}</p>}
        <table className="w-max min-w-full border-collapse text-[12.5px]">
          <thead className="bg-layer sticky top-0 z-[1]">
            <tr>
              {!readOnly && (
                <th className="w-9 border-r border-b px-2">
                  <input type="checkbox" aria-label="Select all rows" className="accent-(--brand) align-middle" checked={!!data?.rows.length && selected.size === data.rows.length}
                    onChange={e => setSelected(e.target.checked ? new Set(data?.rows.map((_, i) => i)) : new Set())} />
                </th>
              )}
              {cols.map(c => (
                <th key={c.name} className="border-r border-b p-0 text-left font-semibold whitespace-nowrap">
                  <button type="button" className="hover:bg-layer-hover flex w-full items-center gap-1.5 px-2.5 py-1.5" onClick={() => toggleSort(c.name)} title={`${c.type}${c.nullable ? '' : ', not null'}`}>
                    {c.primary && <KeyRound className="size-3 text-(--warn-fill)" />}
                    {c.fk && <Link2 className="text-brand size-3" />}
                    <span className="font-mono">{c.name}</span>
                    <span className="text-helper font-mono text-[10.5px] font-normal">{c.type.replace('character varying', 'varchar').replace(/\(.*\)/, '')}</span>
                    {sort?.col === c.name && (sort.dir === 'asc' ? <ArrowUp className="text-brand size-3" /> : <ArrowDown className="text-brand size-3" />)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="font-mono">
            {data?.rows.map((r, ri) => (
              <ContextMenu key={ri}>
                <ContextMenuTrigger asChild>
                  <tr className={cn('hover:bg-layer-hover/50', selected.has(ri) && 'bg-brand-soft')}>
                    {!readOnly && (
                      <td className="border-r border-b px-2 text-center">
                        <input type="checkbox" aria-label={`Select row ${ri + 1}`} className="accent-(--brand) align-middle" checked={selected.has(ri)}
                          onChange={e => setSelected(s => { const n = new Set(s); if (e.target.checked) n.add(ri); else n.delete(ri); return n; })} />
                      </td>
                    )}
                    {cols.map(c => {
                      const v = at(r, c.name);
                      const isEditing = editing?.row === ri && editing.col === c.name;
                      return (
                        <td
                          key={c.name}
                          className={cn('max-w-[24rem] border-r border-b px-2.5 py-1', NUMERIC.test(c.dataType) && 'text-right tabular-nums', v === null && 'text-helper italic', isEditing && 'p-0', !readOnly && 'cursor-text')}
                          onDoubleClick={() => !readOnly && setEditing({ row: ri, col: c.name, value: v === null ? '' : cellText(v) })}
                          title={readOnly ? cellText(v) : `${cellText(v)}\nDouble-click to edit`}
                        >
                          {isEditing ? (
                            <input
                              autoFocus value={editing.value} onChange={e => setEditing({ ...editing, value: e.target.value })}
                              onKeyDown={e => { if (e.key === 'Enter') commitEdit(); if (e.key === 'Escape') setEditing(null); }}
                              onBlur={commitEdit}
                              className="bg-background ring-brand h-7 w-full min-w-40 px-2 font-mono text-[12.5px] outline-none ring-2 ring-inset"
                            />
                          ) : <span className="block truncate">{cellText(v)}</span>}
                        </td>
                      );
                    })}
                  </tr>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-48">
                  {!readOnly && <ContextMenuItem onSelect={() => setRowForm({ row: ri })}><Pencil />Edit row…</ContextMenuItem>}
                  <ContextMenuItem onSelect={() => navigator.clipboard?.writeText(JSON.stringify(Object.fromEntries(cols.map(c => [c.name, at(r, c.name)])), null, 2))}>Copy row as JSON</ContextMenuItem>
                  {!readOnly && <><ContextMenuSeparator /><ContextMenuItem variant="destructive" onSelect={() => remove.mutate([r])}><Trash2 />Delete row</ContextMenuItem></>}
                </ContextMenuContent>
              </ContextMenu>
            ))}
          </tbody>
        </table>
        {data && !data.rows.length && <p className="text-helper p-6 text-center text-xs">{filters.length ? 'No row matches the filters.' : 'This table is empty. Add a row or generate mock data.'}</p>}
      </div>
      <div className="text-muted-foreground flex h-9 shrink-0 items-center gap-2 border-t px-3 text-xs">
        <span className="tabular-nums">{total ? `${page * size + 1}–${Math.min(total, (page + 1) * size)} of ${total.toLocaleString()} rows` : '0 rows'}</span>
        <span className="flex-1" />
        <select className={cn(selectClass, 'h-6')} value={size} onChange={e => { setSize(Number(e.target.value)); setPage(0); }} aria-label="Rows per page">
          {[25, 50, 100, 200, 500].map(s => <option key={s} value={s}>{s} per page</option>)}
        </select>
        <IconButton label="Previous page" disabled={page === 0} onClick={() => setPage(p => p - 1)}><ChevronLeft /></IconButton>
        <span className="tabular-nums">{page + 1} / {pages}</span>
        <IconButton label="Next page" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}><ChevronRight /></IconButton>
      </div>

      {rowForm && data && (
        <RowDialog
          table={table.name} columns={cols} row={rowForm.row === null ? null : data.rows[rowForm.row]} names={names}
          onClose={() => setRowForm(null)}
          onSave={async values => {
            if (rowForm.row === null) await api.insertRow(engine, db, table.name, values);
            else await api.updateRow(engine, db, table.name, keyOf(data.rows[rowForm.row]), values);
            toast.success(rowForm.row === null ? 'Row added' : 'Row saved');
            reload();
          }}
        />
      )}
      {confirmDelete && data && (
        <ConfirmTyped title={`Delete ${selected.size} row${selected.size === 1 ? '' : 's'}?`} message={`From ${table.name}. This can't be undone.`} word="delete" action="Delete"
          onConfirm={() => remove.mutateAsync([...selected].map(i => data.rows[i]))} onClose={() => setConfirmDelete(false)} />
      )}
    </div>
  );
}

/** Add or edit one row with a field per column; NULL is a checkbox, auto columns can stay empty. */
function RowDialog({ table, columns, row, names, onClose, onSave }: {
  table: string; columns: Column[]; row: unknown[] | null; names: string[]; onClose: () => void; onSave: (v: Record<string, unknown>) => Promise<void>;
}) {
  const initial = (c: Column) => (row ? row[names.indexOf(c.name)] : undefined);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(columns.map(c => { const v = initial(c); return [c.name, v === null || v === undefined ? '' : cellText(v)]; })));
  const [nulls, setNulls] = useState<Set<string>>(() => new Set(columns.filter(c => row ? initial(c) === null : c.nullable && !c.default).map(c => c.name)));
  const [skip, setSkip] = useState<Set<string>>(() => new Set(row ? [] : columns.filter(c => c.auto || c.default !== null).map(c => c.name)));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const out: Record<string, unknown> = {};
    for (const c of columns) {
      if (skip.has(c.name)) continue;
      const v = nulls.has(c.name) ? null : values[c.name];
      if (row && cellText(initial(c)) === (v === null ? 'NULL' : v) && (initial(c) === null) === (v === null)) continue;
      out[c.name] = v;
    }
    setPending(true); setError(null);
    try { await onSave(out); onClose(); } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <Modal title={row ? `Edit row in ${table}` : `Add a row to ${table}`} wide onClose={onClose} footer={<>
      {error && <p className="text-destructive mr-auto max-w-md truncate text-xs" title={error}>{error}</p>}
      <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button size="sm" onClick={save} disabled={pending}>{pending && <Loader2 className="animate-spin" />}{row ? 'Save' : 'Add row'}</Button>
    </>}>
      <div className="grid gap-2.5">
        {columns.map(c => {
          const skipped = skip.has(c.name);
          const isNull = nulls.has(c.name);
          return (
            <div key={c.name} className="grid grid-cols-[10rem_1fr] items-start gap-3">
              <div className="grid pt-1.5">
                <span className="truncate font-mono text-[12.5px] font-semibold">{c.name}</span>
                <span className="text-helper truncate font-mono text-[11px]">{c.type}{c.primary ? ' · key' : ''}</span>
              </div>
              <div className="grid gap-1">
                {c.enumValues ? (
                  <select className={cn(selectClass, 'font-mono')} disabled={skipped || isNull} value={values[c.name]} onChange={e => setValues(v => ({ ...v, [c.name]: e.target.value }))}>
                    <option value="" />{c.enumValues.map(x => <option key={x}>{x}</option>)}
                  </select>
                ) : /text|json/.test(c.dataType) ? (
                  <textarea rows={3} disabled={skipped || isNull} value={values[c.name]} onChange={e => setValues(v => ({ ...v, [c.name]: e.target.value }))}
                    className="border-border-strong bg-background focus-visible:border-brand rounded-(--r-sm) border px-2 py-1.5 font-mono text-[12.5px] outline-none disabled:opacity-50" />
                ) : (
                  <Input disabled={skipped || isNull} value={values[c.name]} onChange={e => setValues(v => ({ ...v, [c.name]: e.target.value }))}
                    placeholder={skipped ? (c.auto ? 'filled by the database' : `default: ${c.default}`) : ''} className="bg-background h-8 font-mono text-[12.5px]" />
                )}
                <div className="text-helper flex gap-3 text-[11px]">
                  {c.nullable && <label className="flex items-center gap-1"><input type="checkbox" className="accent-(--brand)" checked={isNull} onChange={e => setNulls(s => { const n = new Set(s); if (e.target.checked) n.add(c.name); else n.delete(c.name); return n; })} />NULL</label>}
                  {!row && (c.auto || c.default !== null) && <label className="flex items-center gap-1"><input type="checkbox" className="accent-(--brand)" checked={skipped} onChange={e => setSkip(s => { const n = new Set(s); if (e.target.checked) n.add(c.name); else n.delete(c.name); return n; })} />{c.auto ? 'Automatic' : 'Use default'}</label>}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

// ---- structure ----
function Structure({ api, engine, db, table, onChanged, onDrop, onRenamed }: {
  api: DbApi; engine: SqlEngine; db: string; table: Table; onChanged: () => void; onDrop: () => void; onRenamed: (n: string) => void;
}) {
  const [colDialog, setColDialog] = useState<{ column: Column | null } | null>(null);
  const [indexDialog, setIndexDialog] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [dropCol, setDropCol] = useState<string | null>(null);
  const alter = async (ops: AlterOp[]) => {
    const r = await api.alterTable(engine, db, table.name, ops);
    toast.success(r.statements.length === 1 ? r.statements[0] : `${r.statements.length} changes applied`);
    onChanged();
  };
  const isView = table.type === 'view';
  return (
    <div className="h-full overflow-auto">
      <div className="grid gap-5 p-4">
        {!isView && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setColDialog({ column: null })}><Plus />Add column</Button>
            <Button size="sm" variant="outline" onClick={() => setIndexDialog(true)}><Zap />Add index</Button>
            <Button size="sm" variant="outline" onClick={() => setRenaming(true)}><Pencil />Rename table</Button>
            <Button size="sm" variant="ghost" className="text-destructive ml-auto" onClick={onDrop}><Trash2 />Drop table</Button>
          </div>
        )}
        <section className="grid gap-2">
          <h3 className="lp-label">Columns</h3>
          <div className="overflow-hidden rounded-(--r-md) border">
            <table className="w-full border-collapse text-[12.5px]">
              <thead className="bg-layer text-left text-xs"><tr>{['Name', 'Type', 'Null', 'Default', 'Key', ''].map(h => <th key={h} className="border-b px-3 py-1.5 font-semibold">{h}</th>)}</tr></thead>
              <tbody>
                {table.columns.map(c => (
                  <tr key={c.name} className="hover:bg-layer-hover/50 group/c">
                    <td className="border-b px-3 py-1.5 font-mono font-semibold">{c.name}</td>
                    <td className="border-b px-3 py-1.5 font-mono">{c.type}</td>
                    <td className="text-muted-foreground border-b px-3 py-1.5 text-xs">{c.nullable ? 'yes' : 'no'}</td>
                    <td className="border-b px-3 py-1.5 font-mono text-xs">{c.default ?? <span className="text-helper">–</span>}</td>
                    <td className="border-b px-3 py-1.5 text-xs">
                      <span className="flex flex-wrap gap-1">
                        {c.primary && <Badge tone="warn">primary</Badge>}
                        {c.auto && <Badge>auto</Badge>}
                        {c.unique && !c.primary && <Badge>unique</Badge>}
                        {c.fk && <Badge tone="brand">→ {c.fk.table}.{c.fk.column}</Badge>}
                      </span>
                    </td>
                    <td className="w-20 border-b px-2 py-1 text-right">
                      {!isView && <span className="inline-flex opacity-0 transition-opacity group-hover/c:opacity-100 focus-within:opacity-100">
                        <IconButton label={`Change ${c.name}`} onClick={() => setColDialog({ column: c })}><Pencil /></IconButton>
                        <IconButton label={`Drop ${c.name}`} danger onClick={() => setDropCol(c.name)}><Trash2 /></IconButton>
                      </span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        {!isView && (
          <section className="grid gap-2">
            <h3 className="lp-label">Indexes</h3>
            <div className="overflow-hidden rounded-(--r-md) border">
              {table.indexes.length === 0 && <p className="text-helper p-3 text-xs">No index.</p>}
              {table.indexes.map(i => (
                <div key={i.name} className="flex items-center gap-3 border-b px-3 py-1.5 text-[12.5px] last:border-b-0">
                  <span className="min-w-0 flex-1 truncate font-mono font-semibold">{i.name}</span>
                  <span className="text-muted-foreground font-mono text-xs">({i.columns.join(', ')})</span>
                  {i.primary ? <Badge tone="warn">primary</Badge> : i.unique ? <Badge>unique</Badge> : <Badge>index</Badge>}
                  {!i.primary && <IconButton label={`Drop index ${i.name}`} danger onClick={() => alter([{ op: 'dropIndex', name: i.name }]).catch(e => toast.error(e.message))}><Trash2 /></IconButton>}
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      {colDialog && <ColumnDialog engine={engine} column={colDialog.column} onClose={() => setColDialog(null)}
        onSave={def => alter(colDialog.column ? [{ op: 'modify', name: colDialog.column.name, column: def }] : [{ op: 'add', column: def }])} />}
      {indexDialog && <IndexDialog table={table} onClose={() => setIndexDialog(false)} onSave={(name, cols, unique) => alter([{ op: 'addIndex', name, columns: cols, unique }])} />}
      {renaming && <RenameDialog current={table.name} onClose={() => setRenaming(false)} onSave={async to => { await api.alterTable(engine, db, table.name, [{ op: 'renameTable', to }]); toast.success(`Renamed to ${to}`); onRenamed(to); }} />}
      {dropCol && <ConfirmTyped title={`Drop column ${dropCol}?`} message={`Its values in every row of ${table.name} are deleted.`} word={dropCol} action="Drop column"
        onConfirm={() => alter([{ op: 'drop', name: dropCol }])} onClose={() => setDropCol(null)} />}
    </div>
  );
}

function Badge({ children, tone }: { children: React.ReactNode; tone?: 'warn' | 'brand' }) {
  return <span className={cn('inline-flex h-5 items-center rounded-full border px-1.5 font-mono text-[10.5px]', tone === 'warn' ? 'border-(--warn-fill)/50 text-warn' : tone === 'brand' ? 'border-brand/40 text-brand' : 'text-muted-foreground')}>{children}</span>;
}

function ColumnFields({ engine, value, onChange, compact }: { engine: SqlEngine; value: ColumnDef; onChange: (c: ColumnDef) => void; compact?: boolean }) {
  const set = (p: Partial<ColumnDef>) => onChange({ ...value, ...p });
  const listId = `rv-types-${engine}`;
  return (
    <div className={cn('grid items-center gap-2', compact ? 'grid-cols-[1fr_1fr_1fr_auto]' : 'grid-cols-2')}>
      <Input value={value.name} onChange={e => set({ name: e.target.value })} placeholder="column_name" className="bg-background h-8 font-mono text-[12.5px]" spellCheck={false} />
      <Input value={value.type} onChange={e => set({ type: e.target.value })} list={listId} placeholder="type" className="bg-background h-8 font-mono text-[12.5px]" spellCheck={false} />
      <datalist id={listId}>{TYPES[engine].map(t => <option key={t} value={t} />)}</datalist>
      <Input value={value.default ?? ''} onChange={e => set({ default: e.target.value || null })} placeholder="default" className="bg-background h-8 font-mono text-[12.5px]" spellCheck={false} />
      <div className={cn('text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 text-[11.5px]', !compact && 'col-span-2')}>
        {([['nullable', 'Null'], ['primary', 'Key'], ['autoIncrement', 'Auto'], ['unique', 'Unique']] as const).map(([k, l]) => (
          <label key={k} className="flex items-center gap-1 whitespace-nowrap"><input type="checkbox" className="accent-(--brand)" checked={!!value[k]} onChange={e => set({ [k]: e.target.checked })} />{l}</label>
        ))}
      </div>
    </div>
  );
}

function CreateTable({ api, engine, db, onClose, onDone }: { api: DbApi; engine: SqlEngine; db: string; onClose: () => void; onDone: (name: string) => void }) {
  const idType = engine === 'mariadb' ? 'BIGINT UNSIGNED' : engine === 'postgres' ? 'bigint' : 'INTEGER';
  const ts = engine === 'mariadb' ? 'TIMESTAMP' : engine === 'postgres' ? 'timestamp' : 'DATETIME';
  const [name, setName] = useState('');
  const [cols, setCols] = useState<ColumnDef[]>([
    { name: 'id', type: idType, primary: true, autoIncrement: true },
    { name: 'name', type: engine === 'postgres' ? 'varchar(255)' : 'VARCHAR(255)' },
    { name: 'created_at', type: ts, nullable: true, default: 'CURRENT_TIMESTAMP' },
  ]);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!name.trim()) { setPreview(''); return; }
    const t = setTimeout(() => api.createTable(engine, db, name.trim(), cols.filter(c => c.name.trim()), true).then(r => { setPreview(r.statements[0]); setError(null); }).catch(e => { setPreview(''); setError(e.message); }), 250);
    return () => clearTimeout(t);
  }, [name, cols]); // eslint-disable-line react-hooks/exhaustive-deps
  const create = async () => {
    setPending(true);
    try { await api.createTable(engine, db, name.trim(), cols.filter(c => c.name.trim())); toast.success(`Table ${name} created`); onDone(name.trim()); onClose(); }
    catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <Modal title="New table" wide onClose={onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button size="sm" onClick={create} disabled={!name.trim() || pending || !!error}>{pending && <Loader2 className="animate-spin" />}Create table</Button>
    </>}>
      <Field label="Table name"><Input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="customers" className="bg-background h-9 font-mono text-[13px]" spellCheck={false} /></Field>
      <div className="grid gap-2">
        <div className="text-muted-foreground grid grid-cols-[1fr_1fr_1fr_auto] gap-2 text-xs font-medium"><span>Column</span><span>Type</span><span>Default</span><span className="w-8" /></div>
        {cols.map((c, i) => (
          <div key={i} className="flex items-start gap-2">
            <div className="min-w-0 flex-1"><ColumnFields compact engine={engine} value={c} onChange={v => setCols(cs => cs.map((x, j) => (j === i ? v : x)))} /></div>
            <IconButton label="Remove column" danger onClick={() => setCols(cs => cs.filter((_, j) => j !== i))}><X /></IconButton>
          </div>
        ))}
        <Button size="xs" variant="outline" className="w-fit" onClick={() => setCols(cs => [...cs, { name: '', type: engine === 'postgres' ? 'text' : 'VARCHAR(255)', nullable: true }])}><Plus />Add column</Button>
      </div>
      {error && name && <p className="text-destructive text-xs">{error}</p>}
      {preview && <pre className="bg-layer max-h-48 overflow-auto rounded-(--r-md) border p-3 font-mono text-[11.5px] leading-relaxed">{preview}</pre>}
    </Modal>
  );
}

function ColumnDialog({ engine, column, onClose, onSave }: { engine: SqlEngine; column: Column | null; onClose: () => void; onSave: (c: ColumnDef) => Promise<void> }) {
  const [def, setDef] = useState<ColumnDef>(column
    ? { name: column.name, type: column.type, nullable: column.nullable, default: column.default, unique: false }
    : { name: '', type: engine === 'postgres' ? 'text' : 'VARCHAR(255)', nullable: true });
  const [error, setError] = useState<string | null>(null);
  const save = async () => { try { await onSave(def); onClose(); } catch (e) { setError((e as Error).message); } };
  return (
    <Modal title={column ? `Change column ${column.name}` : 'Add a column'} onClose={onClose}
      description={engine === 'sqlite' && column ? 'SQLite cannot change an existing column. Add a new one instead.' : undefined}
      footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" disabled={!def.name.trim() || !def.type.trim()} onClick={save}>{column ? 'Apply' : 'Add column'}</Button></>}>
      <ColumnFields engine={engine} value={def} onChange={setDef} />
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

function IndexDialog({ table, onClose, onSave }: { table: Table; onClose: () => void; onSave: (name: string, cols: string[], unique: boolean) => Promise<void> }) {
  const [cols, setCols] = useState<string[]>([]);
  const [unique, setUnique] = useState(false);
  const [name, setName] = useState('');
  const auto = `${table.name.replace(/\W/g, '_')}_${cols.join('_')}_${unique ? 'unique' : 'index'}`;
  const [error, setError] = useState<string | null>(null);
  const save = async () => { try { await onSave(name || auto, cols, unique); onClose(); } catch (e) { setError((e as Error).message); } };
  return (
    <Modal title="Add an index" description="Indexes make lookups on these columns fast; a unique index also refuses duplicates." onClose={onClose}
      footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" disabled={!cols.length} onClick={save}>Add index</Button></>}>
      <Field label="Columns (in order)">
        <div className="flex flex-wrap gap-1.5">
          {table.columns.map(c => (
            <button key={c.name} type="button" onClick={() => setCols(cs => (cs.includes(c.name) ? cs.filter(x => x !== c.name) : [...cs, c.name]))}
              className={cn('h-7 rounded-full border px-2.5 font-mono text-xs', cols.includes(c.name) ? 'bg-brand-soft text-brand border-brand/40' : 'hover:bg-layer-hover')}>
              {cols.includes(c.name) && <span className="mr-1">{cols.indexOf(c.name) + 1}</span>}{c.name}
            </button>
          ))}
        </div>
      </Field>
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" className="accent-(--brand)" checked={unique} onChange={e => setUnique(e.target.checked)} />Unique</label>
      <Field label="Name"><Input value={name} onChange={e => setName(e.target.value)} placeholder={auto} className="bg-background h-8 font-mono text-[12.5px]" /></Field>
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

function RenameDialog({ current, onClose, onSave }: { current: string; onClose: () => void; onSave: (to: string) => Promise<void> }) {
  const [to, setTo] = useState(current);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={`Rename ${current}`} onClose={onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button size="sm" disabled={!to.trim() || to === current} onClick={() => onSave(to.trim()).then(onClose).catch(e => setError(e.message))}>Rename</Button>
    </>}>
      <Input autoFocus value={to} onChange={e => setTo(e.target.value)} className="bg-background h-9 font-mono text-[13px]" />
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

function ImportDialog({ api, engine, db, tables, initial, onDone, onClose }: {
  api: DbApi; engine: SqlEngine; db: string; tables: string[]; initial: string | null; onDone: () => void; onClose: () => void;
}) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [table, setTable] = useState(initial ?? tables[0] ?? '');
  const [skipAuto, setSkipAuto] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const csv = !!file && /\.(csv|tsv|txt)$/i.test(file.name);
  const go = async () => {
    if (!file) return;
    setPending(true); setError(null);
    try {
      if (csv) {
        const r = await api.importCsv(engine, db, table, file.text, skipAuto);
        toast.success(`${r.inserted} rows imported into ${table}${r.skippedColumns.length ? ` (ignored: ${r.skippedColumns.join(', ')})` : ''}`);
      } else {
        await api.importSql(engine, db, file.text);
        toast.success(`${file.name} imported`);
      }
      onDone(); onClose();
    } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <Modal title="Import" description="A .sql dump runs as one script in this database. A .csv file adds rows to a table: its first line names the columns." onClose={onClose}
      footer={<><Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button><Button size="sm" disabled={!file || pending || (csv && !table)} onClick={go}>{pending ? <Loader2 className="animate-spin" /> : <FileUp />}Import</Button></>}>
      <Button variant="outline" size="sm" className="w-fit" onClick={() => pickFile('.sql,.csv,.tsv,.txt').then(f => f && setFile(f)).catch(e => setError(e.message))}>
        <FileUp />{file ? file.name : 'Choose a .sql or .csv file'}
      </Button>
      {file && <pre className="bg-layer max-h-40 overflow-auto rounded-(--r-md) border p-2 font-mono text-[11px] leading-relaxed">{file.text.slice(0, 1500)}{file.text.length > 1500 ? '\n…' : ''}</pre>}
      {csv && (
        <>
          <Field label="Into table"><select className={selectClass} value={table} onChange={e => setTable(e.target.value)}>{tables.map(t => <option key={t}>{t}</option>)}</select></Field>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" className="accent-(--brand)" checked={skipAuto} onChange={e => setSkipAuto(e.target.checked)} />Let the database number the rows (ignore the id column of the file)</label>
        </>
      )}
      {error && <p className="text-destructive text-xs break-words">{error}</p>}
    </Modal>
  );
}
