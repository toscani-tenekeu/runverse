// MariaDB, PostgreSQL and SQLite: schema tree, data grid, structure, SQL editor, commands.
import { createAsync, revalidate } from '@solidjs/router';
import {
  ArrowDownIcon, ArrowUpIcon, ChevronLeftIcon, ChevronRightIcon, Columns3Icon, DatabaseIcon, DownloadIcon, EyeIcon, FileUpIcon, FilterIcon,
  KeyRoundIcon, Link2Icon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, SparklesIcon, Table2Icon, TerminalIcon, Trash2Icon, UploadIcon,
  Wand2Icon, XIcon, ZapIcon,
} from 'lucide-solid';
import { createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, Show, Switch, untrack, type JSX } from 'solid-js';
import { createStore } from 'solid-js/store';
import {
  Button, ContextMenu, ContextMenuContent, ContextMenuTrigger, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tooltip, buttonClass, toast,
} from '@/components/ui';
import { cx } from '@/lib/utils';
import {
  dbApi, download, formatBytes, type AlterOp, type Column, type ColumnDef, type EngineState, type Filter, type SqlEngine, type Table,
} from './api';
import { rowsQuery, schemaQuery, settle } from './queries';
import { cellText, Check, ConfirmTyped, DbModal, Empty, Field, IconButton, iconButtonClass, pickFile, Spinner, Tabs, type TabDef } from './ui';
import { QueryPanel } from './QueryPanel';
import { CommandsPanel, MockDialog, SampleDialog } from './shared';
import { ConnectionView } from './ConnectionView';

type Tab = 'data' | 'structure' | 'query' | 'commands' | 'connection';
type Dialog = null | 'create' | 'mock' | 'sample' | 'import';

const TYPES: Record<SqlEngine, string[]> = {
  mariadb: ['INT', 'BIGINT', 'BIGINT UNSIGNED', 'TINYINT(1)', 'DECIMAL(10,2)', 'DOUBLE', 'VARCHAR(255)', 'CHAR(36)', 'TEXT', 'LONGTEXT', 'DATE', 'DATETIME', 'TIMESTAMP', 'JSON', 'BOOLEAN', "ENUM('a','b')", 'BLOB'],
  postgres: ['integer', 'bigint', 'smallint', 'numeric(10,2)', 'double precision', 'real', 'varchar(255)', 'char(36)', 'text', 'uuid', 'date', 'timestamp', 'timestamptz', 'boolean', 'jsonb', 'bytea'],
  sqlite: ['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC', 'VARCHAR(255)', 'DATETIME', 'BOOLEAN'],
};

const TABS: TabDef<Tab>[] = [
  { id: 'data', label: 'Data', icon: <Table2Icon /> },
  { id: 'structure', label: 'Structure', icon: <Columns3Icon /> },
  { id: 'query', label: 'SQL', icon: <TerminalIcon /> },
  { id: 'commands', label: 'Commands', icon: <ZapIcon /> },
  { id: 'connection', label: 'Connection', icon: <Link2Icon /> },
];

/** Table names as the engine wants them in SQL. */
export const quote = (engine: SqlEngine, name: string) =>
  engine === 'mariadb' ? `\`${name.replace(/`/g, '``')}\`` : name.split('.').map(p => (/^[a-z_][a-z0-9_]*$/.test(p) ? p : `"${p.replace(/"/g, '""')}"`)).join('.');

const toggled = <T,>(set: Set<T>, x: T, on = !set.has(x)) => { const n = new Set(set); if (on) n.add(x); else n.delete(x); return n; };

export function SqlWorkbench(props: {
  engine: SqlEngine; state: EngineState; workspaceId: string; isLaravel: boolean; onRunInTerminal?: (c: string) => void; onShowEnv: () => void;
}) {
  const api = () => dbApi(props.workspaceId);
  const [db, setDb] = createSignal(untrack(() => (props.engine === 'sqlite' ? 'database.sqlite' : 'app')));
  const [table, setTable] = createSignal<string | null>(null);
  const [tab, setTab] = createSignal<Tab>('data');
  const [sql, setSql] = createSignal('');
  const [dialog, setDialog] = createSignal<Dialog>(null);
  const [dropping, setDropping] = createSignal<Table | null>(null);

  // The db is part of the result, so a switch of database reads as loading rather than showing the old tables.
  const schema = createAsync(async () => {
    const d = db();
    return { db: d, ...(await settle(schemaQuery(props.workspaceId, props.engine, d))) };
  });
  const loading = () => schema()?.db !== db();
  const tables = createMemo(() => (loading() ? [] : schema()?.value?.tables ?? []));
  const current = createMemo(() => tables().find(t => t.name === table()) ?? null);
  const baseTables = () => tables().filter(t => t.type === 'table').map(t => t.name);
  const refresh = () => revalidate([schemaQuery.key, rowsQuery.key]);

  // Keep a table selected once there are some.
  createEffect(on(schema, s => {
    if (!s || s.db !== db() || !s.value) return;
    const name = untrack(table);
    if (!name || !s.value.tables.some(t => t.name === name)) setTable(s.value.tables[0]?.name ?? null);
  }));
  createEffect(on(table, t => { if (!untrack(sql) && t) setSql(`SELECT * FROM ${quote(props.engine, t)} LIMIT 100;`); }));

  const exportDump = (format: 'sql' | 'csv' | 'json', t?: string) =>
    download(api().exportUrl(props.engine, db(), format, t)).catch(e => toast.error((e as Error).message));

  return (
    <div class="db-split">
      <SchemaTree
        engine={props.engine} db={db()} databases={schema()?.value?.databases ?? []} onDb={d => { setDb(d); setTable(null); setSql(''); }}
        tables={tables()} loading={loading()} error={loading() ? undefined : schema()?.error?.message} selected={table()}
        onSelect={t => { setTable(t); if (tab() !== 'structure') setTab('data'); }}
        onRefresh={refresh} onCreate={() => setDialog('create')} onMock={() => setDialog('mock')} onSample={() => setDialog('sample')} onImport={() => setDialog('import')}
        onExport={exportDump} onDrop={t => setDropping(t)}
        onQuery={t => { setSql(`SELECT * FROM ${quote(props.engine, t)} LIMIT 100;`); setTab('query'); }}
      />
      <div class="db-col">
        <Tabs tabs={TABS} value={tab()} onChange={setTab} right={
          <Show when={(tab() === 'data' || tab() === 'structure') && current()}>
            {c => (
              <>
                <span class="db-current truncate">{c().name}{c().type === 'view' ? ' (view)' : ''}</span>
                <Show when={c().type === 'table'}><Button size="xs" variant="outline" onClick={() => setDialog('mock')}><Wand2Icon />Mock data</Button></Show>
                <Menu placement="bottom-end">
                  <MenuTrigger class={buttonClass('ghost', 'xs')}><DownloadIcon />Export</MenuTrigger>
                  <MenuContent>
                    <MenuItem onSelect={() => exportDump('csv', c().name)}>{c().name}.csv</MenuItem>
                    <MenuItem onSelect={() => exportDump('json', c().name)}>{c().name}.json</MenuItem>
                    <MenuItem onSelect={() => exportDump('sql', c().name)}>{c().name}.sql (structure + data)</MenuItem>
                  </MenuContent>
                </Menu>
              </>
            )}
          </Show>
        } />
        <div class="db-fill">
          <Switch>
            <Match when={tab() === 'connection'}><ConnectionView state={props.state} workspaceId={props.workspaceId} onShowEnv={props.onShowEnv} /></Match>
            <Match when={tab() === 'commands'}>
              <CommandsPanel engine={props.engine} workspaceId={props.workspaceId} db={db()} tables={tables().map(t => t.name)} isLaravel={props.isLaravel} onRunInTerminal={props.onRunInTerminal} />
            </Match>
            <Match when={tab() === 'query'}>
              <QueryPanel workspaceId={props.workspaceId} engine={props.engine} db={db()} text={sql()} onText={setSql} onChanged={refresh} />
            </Match>
            <Match when={!current() && !loading()}>
              <Empty icon={<DatabaseIcon />} title={schema()?.value?.missing ? `${db()} does not exist yet` : 'No tables yet'} action={
                <div class="db-row-wrap is-center">
                  <Button size="sm" onClick={() => setDialog('create')}><PlusIcon />Create a table</Button>
                  <Button size="sm" variant="outline" onClick={() => setDialog('sample')}><SparklesIcon />Load sample data</Button>
                  <Button size="sm" variant="outline" onClick={() => setDialog('import')}><FileUpIcon />Import .sql</Button>
                </div>
              }>Create one, load the sample users/posts/products/orders, or import a dump. {props.isLaravel && 'Laravel migrations work too: see Commands.'}</Empty>
            </Match>
            {/* Keyed by database and table: another table starts on page 1 with no filters. */}
            <Match when={tab() === 'data' && current() && `${db()}/${current()!.name}`} keyed>
              <DataGrid workspaceId={props.workspaceId} engine={props.engine} db={db()} table={current()!} />
            </Match>
            <Match when={tab() === 'structure' && current() && `${db()}/${current()!.name}`} keyed>
              <Structure workspaceId={props.workspaceId} engine={props.engine} db={db()} table={current()!} onChanged={refresh}
                onDrop={() => setDropping(current())} onRenamed={n => { setTable(n); refresh(); }} />
            </Match>
          </Switch>
        </div>
      </div>

      <Switch>
        <Match when={dialog() === 'create'}>
          <CreateTable workspaceId={props.workspaceId} engine={props.engine} db={db()} onClose={() => setDialog(null)}
            onDone={n => { refresh(); setTable(n); setTab('structure'); }} />
        </Match>
        <Match when={dialog() === 'mock'}>
          <MockDialog engine={props.engine} workspaceId={props.workspaceId} db={db()} tables={baseTables()} initial={table() ?? undefined} onDone={refresh} onClose={() => setDialog(null)} />
        </Match>
        <Match when={dialog() === 'sample'}>
          <SampleDialog engine={props.engine} workspaceId={props.workspaceId} db={db()} onDone={refresh} onClose={() => setDialog(null)} />
        </Match>
        <Match when={dialog() === 'import'}>
          <ImportDialog workspaceId={props.workspaceId} engine={props.engine} db={db()} tables={baseTables()} initial={table()} onDone={refresh} onClose={() => setDialog(null)} />
        </Match>
      </Switch>
      <Show when={dropping()}>
        {d => (
          <ConfirmTyped
            title={`Drop ${d().type} ${d().name}?`} message={d().type === 'view' ? 'The view goes away; its tables stay.' : `Every row of ${d().name} is deleted with it.`}
            word={d().name} action={`Drop ${d().type}`}
            onConfirm={async () => {
              const t = d();
              await api().dropTable(props.engine, db(), t.name, t.type === 'view');
              toast.success(`${t.name} dropped`); setTable(null); refresh();
            }}
            onClose={() => setDropping(null)}
          />
        )}
      </Show>
    </div>
  );
}

// ---- tree ----
function SchemaTree(props: {
  engine: SqlEngine; db: string; databases: string[]; onDb: (d: string) => void; tables: Table[]; loading: boolean; error?: string; selected: string | null;
  onSelect: (t: string) => void; onRefresh: () => void; onCreate: () => void; onMock: () => void; onSample: () => void; onImport: () => void;
  onExport: (f: 'sql' | 'csv' | 'json', t?: string) => void; onDrop: (t: Table) => void; onQuery: (t: string) => void;
}) {
  const [open, setOpen] = createSignal<Set<string>>(new Set());
  const [find, setFind] = createSignal('');
  const list = () => props.tables.filter(t => t.name.toLowerCase().includes(find().toLowerCase()));
  const totalSize = () => props.tables.reduce((n, t) => n + (t.sizeBytes ?? 0), 0);
  return (
    <aside class="db-side" aria-label="Schema">
      <div class="db-side-head">
        <div class="db-row">
          <select class="field field-sm db-mono db-grow" value={props.db} onChange={e => props.onDb(e.currentTarget.value)} aria-label="Database">
            <For each={[...new Set([props.db, ...props.databases])]}>{d => <option value={d}>{d}</option>}</For>
          </select>
          <IconButton label="Refresh" onClick={props.onRefresh}><RefreshCwIcon /></IconButton>
          <Menu placement="bottom-end">
            <Tooltip content="Add or import"><MenuTrigger class={iconButtonClass()} aria-label="Add or import"><PlusIcon /></MenuTrigger></Tooltip>
            <MenuContent class="db-menu-wide">
              <MenuItem onSelect={props.onCreate}><Table2Icon />New table…</MenuItem>
              <MenuItem onSelect={props.onMock} disabled={!props.tables.length}><Wand2Icon />Mock data…</MenuItem>
              <MenuItem onSelect={props.onSample}><SparklesIcon />Load sample data…</MenuItem>
              <MenuSeparator />
              <MenuItem onSelect={props.onImport}><FileUpIcon />Import .sql or .csv…</MenuItem>
              <MenuItem onSelect={() => props.onExport('sql')}><UploadIcon />Export database (.sql)</MenuItem>
            </MenuContent>
          </Menu>
        </div>
        <div class="db-search">
          <SearchIcon />
          <input class="field field-sm" value={find()} onInput={e => setFind(e.currentTarget.value)} placeholder="Find a table" />
        </div>
      </div>
      <div class="db-side-list" role="tree">
        <Show when={props.loading}><p class="db-loading db-pad-sm"><Spinner />Reading schema…</p></Show>
        <Show when={props.error}><p class="db-error db-pad-sm">{props.error}</p></Show>
        <Show when={!props.loading && !props.error && !list().length}><p class="db-hint db-pad-sm">{find() ? 'No match.' : 'No tables.'}</p></Show>
        <For each={list()}>
          {t => {
            const expanded = () => open().has(t.name);
            return (
              <div>
                <ContextMenu>
                  <ContextMenuTrigger
                    as="div" role="treeitem" aria-expanded={expanded()} aria-selected={props.selected === t.name}
                    class="db-tree-row" classList={{ 'is-active': props.selected === t.name }} onClick={() => props.onSelect(t.name)}
                  >
                    <button type="button" class="db-disclosure" aria-label={expanded() ? 'Collapse' : 'Expand'}
                      onClick={e => { e.stopPropagation(); setOpen(o => toggled(o, t.name)); }}>
                      <ChevronRightIcon classList={{ 'is-open': expanded() }} />
                    </button>
                    <Show when={t.type === 'view'} fallback={<Table2Icon class="db-tree-icon" />}><EyeIcon class="db-tree-icon" /></Show>
                    <span class="db-tree-name truncate">{t.name}</span>
                    <Show when={t.rows !== null}><span class="db-count-badge">{t.rows! < 10000 ? t.rows : `${Math.round(t.rows! / 1000)}k`}</span></Show>
                  </ContextMenuTrigger>
                  <ContextMenuContent class="db-menu-wide">
                    <MenuItem onSelect={() => props.onSelect(t.name)}><Table2Icon />Open data</MenuItem>
                    <MenuItem onSelect={() => props.onQuery(t.name)}><TerminalIcon />Query in SQL</MenuItem>
                    <MenuSeparator />
                    <MenuItem onSelect={() => props.onExport('csv', t.name)}><DownloadIcon />Export CSV</MenuItem>
                    <MenuItem onSelect={() => props.onExport('json', t.name)}><DownloadIcon />Export JSON</MenuItem>
                    <MenuItem onSelect={() => props.onExport('sql', t.name)}><DownloadIcon />Export SQL</MenuItem>
                    <MenuSeparator />
                    <MenuItem danger onSelect={() => props.onDrop(t)}><Trash2Icon />Drop {t.type}…</MenuItem>
                  </ContextMenuContent>
                </ContextMenu>
                <Show when={expanded()}>
                  <div class="db-tree-children">
                    <For each={t.columns}>
                      {c => (
                        <div class="db-tree-col" title={`${c.type}${c.nullable ? '' : ' not null'}${c.default !== null ? ` default ${c.default}` : ''}`}>
                          <Switch fallback={<span class="db-icon-gap" />}>
                            <Match when={c.primary}><KeyRoundIcon class="db-key-icon" /></Match>
                            <Match when={c.fk}><Link2Icon class="db-fk-icon" /></Match>
                          </Switch>
                          <span class="db-mono truncate db-grow">{c.name}</span>
                          <span class="db-type truncate">{c.type.replace('character varying', 'varchar')}</span>
                        </div>
                      )}
                    </For>
                    <For each={t.indexes.filter(i => !i.primary)}>
                      {i => (
                        <div class="db-tree-col helper" title={`${i.unique ? 'unique ' : ''}index on ${i.columns.join(', ')}`}>
                          <ZapIcon class="db-index-icon" /><span class="db-mono truncate">{i.name}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
      <Show when={props.tables.length > 0}>
        <p class="db-side-foot">
          {props.tables.length} table{props.tables.length === 1 ? '' : 's'}{props.tables.some(t => t.sizeBytes) ? ` · ${formatBytes(totalSize())}` : ''}
        </p>
      </Show>
    </aside>
  );
}

// ---- data grid ----
const OPS = [
  { id: 'contains', label: 'contains' }, { id: '=', label: '=' }, { id: '!=', label: '≠' }, { id: '>', label: '>' }, { id: '<', label: '<' },
  { id: '>=', label: '≥' }, { id: '<=', label: '≤' }, { id: 'starts', label: 'starts with' }, { id: 'null', label: 'is NULL' }, { id: 'notnull', label: 'is not NULL' },
];
const NUMERIC = /int|numeric|decimal|real|double|float|serial|money|number/;
const shortType = (t: string) => t.replace('character varying', 'varchar').replace(/\(.*\)/, '');

function DataGrid(props: { workspaceId: string; engine: SqlEngine; db: string; table: Table }) {
  const api = () => dbApi(props.workspaceId);
  const [page, setPage] = createSignal(0);
  const [size, setSize] = createSignal(50);
  const [sort, setSort] = createSignal<{ col: string; dir: 'asc' | 'desc' } | null>(null);
  const [filters, setFilters] = createSignal<Filter[]>([]);
  const [draft, setDraft] = createStore<Filter>({ column: untrack(() => props.table.columns[0]?.name ?? ''), op: 'contains', value: '' });
  const [showFilter, setShowFilter] = createSignal(false);
  const [selected, setSelected] = createSignal<Set<number>>(new Set());
  const [editing, setEditing] = createSignal<{ row: number; col: string; value: string } | null>(null);
  const [rowForm, setRowForm] = createSignal<{ row: number | null } | null>(null);
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const [fetching, setFetching] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);
  const readOnly = () => props.table.type === 'view';

  const rows = createAsync(async () => {
    const args = { page: page(), size: size(), sort: sort()?.col, dir: sort()?.dir, filters: filters() };
    setFetching(true);
    try { return await settle(rowsQuery(props.workspaceId, props.engine, props.db, props.table.name, args)); } finally { setFetching(false); }
  });
  // The previous page stays on screen while the next one loads.
  const data = () => rows.latest?.value;
  const cols = () => data()?.columns ?? props.table.columns;
  const names = () => data()?.names ?? [];
  const at = (r: unknown[], col: string) => r[names().indexOf(col)];
  const keyOf = (r: unknown[]) => Object.fromEntries((data()?.key ?? []).map(k => [k, at(r, k)]));
  const reload = () => { setSelected(new Set<number>()); void revalidate([rowsQuery.key, schemaQuery.key]); };

  const remove = async (rs: unknown[][]) => {
    setRemoving(true);
    try {
      const r = await api().deleteRows(props.engine, props.db, props.table.name, rs.map(keyOf));
      toast.success(`${r.affected} row${r.affected === 1 ? '' : 's'} deleted`);
      reload();
    } finally { setRemoving(false); }
  };

  const total = () => data()?.total ?? 0;
  const pages = () => Math.max(1, Math.ceil(total() / size()));
  const toggleSort = (c: string) => {
    setPage(0);
    setSort(s => (!s || s.col !== c ? { col: c, dir: 'asc' } : s.dir === 'asc' ? { col: c, dir: 'desc' } : null));
  };
  const addFilter = () => {
    if (!draft.column) return;
    setFilters(f => [...f, { column: draft.column, op: draft.op, value: draft.value }]);
    setDraft('value', '');
    setPage(0);
  };
  let saving = false;
  const commitEdit = async () => {
    const e = editing();
    const d = data();
    if (!e || !d || saving) return;
    const r = d.rows[e.row];
    if (cellText(at(r, e.col)) === e.value) return setEditing(null);
    saving = true;
    try {
      await api().updateRow(props.engine, props.db, props.table.name, keyOf(r), { [e.col]: e.value });
      setEditing(null);
      reload();
    } catch (err) { toast.error((err as Error).message); } finally { saving = false; }
  };
  const nullOp = (op: string) => op === 'null' || op === 'notnull';
  const allSelected = () => !!data()?.rows.length && selected().size === data()!.rows.length;

  return (
    <div class="db-col">
      <div class="db-toolbar is-wrap">
        <Show when={!readOnly()}><Button size="xs" onClick={() => setRowForm({ row: null })}><PlusIcon />Add row</Button></Show>
        <Show when={!readOnly() && selected().size > 0}>
          <Button size="xs" variant="danger" onClick={() => setConfirmDelete(true)} disabled={removing()}><Trash2Icon />Delete {selected().size}</Button>
        </Show>
        <Button size="xs" variant={showFilter() || filters().length ? 'secondary' : 'ghost'} onClick={() => setShowFilter(s => !s)}>
          <FilterIcon />Filter{filters().length ? ` (${filters().length})` : ''}
        </Button>
        <For each={filters()}>
          {(f, i) => (
            <span class="db-chip">
              {f.column} {OPS.find(o => o.id === f.op)?.label} {nullOp(f.op) ? '' : `"${f.value}"`}
              <button type="button" aria-label="Remove filter" onClick={() => { setFilters(fs => fs.filter((_, j) => j !== i())); setPage(0); }}><XIcon /></button>
            </span>
          )}
        </For>
        <span class="db-spacer" />
        <Show when={fetching()}><Spinner class="helper" /></Show>
        <IconButton label="Reload" onClick={reload}><RefreshCwIcon /></IconButton>
      </div>
      <Show when={showFilter()}>
        <form class="db-filter-bar" onSubmit={e => { e.preventDefault(); addFilter(); }}>
          <select class="field field-sm db-mono db-auto" value={draft.column} onChange={e => setDraft('column', e.currentTarget.value)}>
            <For each={cols()}>{c => <option>{c.name}</option>}</For>
          </select>
          <select class="field field-sm db-auto" value={draft.op} onChange={e => setDraft('op', e.currentTarget.value)}>
            <For each={OPS}>{o => <option value={o.id}>{o.label}</option>}</For>
          </select>
          <Show when={!nullOp(draft.op)}>
            <input class="field field-sm db-mono db-w-48" value={draft.value ?? ''} onInput={e => setDraft('value', e.currentTarget.value)} placeholder="value" />
          </Show>
          <Button size="xs" type="submit">Apply</Button>
        </form>
      </Show>
      <div class="db-scroll">
        <Show when={rows.latest?.error}>{err => <p class="db-error db-pad">{err().message}</p>}</Show>
        <table class="db-grid is-data">
          <thead>
            <tr>
              <Show when={!readOnly()}>
                <th class="db-check-col">
                  <input type="checkbox" aria-label="Select all rows" checked={allSelected()}
                    onChange={e => setSelected(e.currentTarget.checked ? new Set(data()?.rows.map((_, i) => i)) : new Set<number>())} />
                </th>
              </Show>
              <For each={cols()}>
                {c => (
                  <th class="db-sort-th">
                    <button type="button" class="db-sort" onClick={() => toggleSort(c.name)} title={`${c.type}${c.nullable ? '' : ', not null'}`}>
                      <Show when={c.primary}><KeyRoundIcon class="db-key-icon" /></Show>
                      <Show when={c.fk}><Link2Icon class="db-fk-icon" /></Show>
                      <span class="db-mono">{c.name}</span>
                      <span class="db-type">{shortType(c.type)}</span>
                      <Show when={sort()?.col === c.name}>
                        <Show when={sort()?.dir === 'asc'} fallback={<ArrowDownIcon class="db-fk-icon" />}><ArrowUpIcon class="db-fk-icon" /></Show>
                      </Show>
                    </button>
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <tbody class="db-mono">
            <For each={data()?.rows ?? []}>
              {(r, ri) => (
                <ContextMenu>
                  <ContextMenuTrigger as="tr" classList={{ 'is-selected': selected().has(ri()) }}>
                    <Show when={!readOnly()}>
                      <td class="db-check-col">
                        <input type="checkbox" aria-label={`Select row ${ri() + 1}`} checked={selected().has(ri())}
                          onChange={e => setSelected(s => toggled(s, ri(), e.currentTarget.checked))} />
                      </td>
                    </Show>
                    <For each={cols()}>
                      {c => {
                        const v = () => at(r, c.name);
                        const isEditing = () => editing()?.row === ri() && editing()?.col === c.name;
                        return (
                          <td
                            class="db-data-cell"
                            classList={{ 'is-num': NUMERIC.test(c.dataType), 'is-null': v() === null, 'is-editing': isEditing(), 'is-editable': !readOnly() }}
                            onDblClick={() => !readOnly() && setEditing({ row: ri(), col: c.name, value: v() === null ? '' : cellText(v()) })}
                            title={readOnly() ? cellText(v()) : `${cellText(v())}\nDouble-click to edit`}
                          >
                            <Show when={isEditing()} fallback={<span class="db-block truncate">{cellText(v())}</span>}>
                              <input
                                ref={el => queueMicrotask(() => el.focus())} class="db-cell-input" value={editing()?.value ?? ''}
                                onInput={e => { const x = editing(); if (x) setEditing({ ...x, value: e.currentTarget.value }); }}
                                onKeyDown={e => { if (e.key === 'Enter') void commitEdit(); if (e.key === 'Escape') setEditing(null); }}
                                onBlur={() => void commitEdit()}
                              />
                            </Show>
                          </td>
                        );
                      }}
                    </For>
                  </ContextMenuTrigger>
                  <ContextMenuContent class="db-menu">
                    <Show when={!readOnly()}><MenuItem onSelect={() => setRowForm({ row: ri() })}><PencilIcon />Edit row…</MenuItem></Show>
                    <MenuItem onSelect={() => navigator.clipboard?.writeText(JSON.stringify(Object.fromEntries(cols().map(c => [c.name, at(r, c.name)])), null, 2))}>
                      Copy row as JSON
                    </MenuItem>
                    <Show when={!readOnly()}>
                      <MenuSeparator />
                      <MenuItem danger onSelect={() => remove([r]).catch(e => toast.error((e as Error).message))}><Trash2Icon />Delete row</MenuItem>
                    </Show>
                  </ContextMenuContent>
                </ContextMenu>
              )}
            </For>
          </tbody>
        </table>
        <Show when={data() && !data()!.rows.length}>
          <p class="db-hint db-pad-lg is-center">{filters().length ? 'No row matches the filters.' : 'This table is empty. Add a row or generate mock data.'}</p>
        </Show>
      </div>
      <div class="db-pager">
        <span class="db-num">{total() ? `${page() * size() + 1}–${Math.min(total(), (page() + 1) * size())} of ${total().toLocaleString()} rows` : '0 rows'}</span>
        <span class="db-spacer" />
        <select class="field field-sm db-auto db-select-6" value={size()} onChange={e => { setSize(Number(e.currentTarget.value)); setPage(0); }} aria-label="Rows per page">
          <For each={[25, 50, 100, 200, 500]}>{s => <option value={s}>{s} per page</option>}</For>
        </select>
        <IconButton label="Previous page" disabled={page() === 0} onClick={() => setPage(p => p - 1)}><ChevronLeftIcon /></IconButton>
        <span class="db-num">{page() + 1} / {pages()}</span>
        <IconButton label="Next page" disabled={page() + 1 >= pages()} onClick={() => setPage(p => p + 1)}><ChevronRightIcon /></IconButton>
      </div>

      <Show when={rowForm() && data() ? rowForm() : null}>
        {form => {
          const row = form().row === null ? null : data()!.rows[form().row!];
          return (
            <RowDialog
              table={props.table.name} columns={cols()} row={row} names={names()}
              onClose={() => setRowForm(null)}
              onSave={async values => {
                if (row === null) await api().insertRow(props.engine, props.db, props.table.name, values);
                else await api().updateRow(props.engine, props.db, props.table.name, keyOf(row), values);
                toast.success(row === null ? 'Row added' : 'Row saved');
                reload();
              }}
            />
          );
        }}
      </Show>
      <Show when={confirmDelete() && data()}>
        <ConfirmTyped
          title={`Delete ${selected().size} row${selected().size === 1 ? '' : 's'}?`} message={`From ${props.table.name}. This can't be undone.`} word="delete" action="Delete"
          onConfirm={() => remove([...selected()].map(i => data()!.rows[i]))} onClose={() => setConfirmDelete(false)}
        />
      </Show>
    </div>
  );
}

/** Add or edit one row with a field per column; NULL is a checkbox, auto columns can stay empty. */
function RowDialog(props: {
  table: string; columns: Column[]; row: unknown[] | null; names: string[]; onClose: () => void; onSave: (v: Record<string, unknown>) => Promise<void>;
}) {
  // A snapshot: the row being edited does not change under the person's hands.
  const { columns, row, names } = untrack(() => ({ columns: props.columns, row: props.row, names: props.names }));
  const initial = (c: Column) => (row ? row[names.indexOf(c.name)] : undefined);
  const [values, setValues] = createStore<Record<string, string>>(
    Object.fromEntries(columns.map(c => { const v = initial(c); return [c.name, v === null || v === undefined ? '' : cellText(v)]; })),
  );
  const [nulls, setNulls] = createSignal(new Set(columns.filter(c => (row ? initial(c) === null : c.nullable && !c.default)).map(c => c.name)));
  const [skip, setSkip] = createSignal(new Set(row ? [] : columns.filter(c => c.auto || c.default !== null).map(c => c.name)));
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const save = async () => {
    const out: Record<string, unknown> = {};
    for (const c of columns) {
      if (skip().has(c.name)) continue;
      const v = nulls().has(c.name) ? null : values[c.name];
      if (row && cellText(initial(c)) === (v === null ? 'NULL' : v) && (initial(c) === null) === (v === null)) continue;
      out[c.name] = v;
    }
    setPending(true); setError(null);
    try { await props.onSave(out); props.onClose(); } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal title={row ? `Edit row in ${props.table}` : `Add a row to ${props.table}`} wide onClose={props.onClose} footer={<>
      <Show when={error()}><p class="db-error db-footer-error truncate" title={error()!}>{error()}</p></Show>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" onClick={save} disabled={pending()}><Show when={pending()}><Spinner /></Show>{row ? 'Save' : 'Add row'}</Button>
    </>}>
      <div class="db-stack">
        <For each={columns}>
          {c => {
            const off = () => skip().has(c.name) || nulls().has(c.name);
            const set = (v: string) => setValues(c.name, v);
            return (
              <div class="db-form-row">
                <div class="db-form-name">
                  <span class="db-mono db-strong truncate">{c.name}</span>
                  <span class="db-type truncate">{c.type}{c.primary ? ' · key' : ''}</span>
                </div>
                <div class="db-stack-xs">
                  <Switch fallback={
                    <input class="field field-sm db-mono" disabled={off()} value={values[c.name]} onInput={e => set(e.currentTarget.value)}
                      placeholder={skip().has(c.name) ? (c.auto ? 'filled by the database' : `default: ${c.default}`) : ''} />
                  }>
                    <Match when={c.enumValues}>
                      {vals => (
                        <select class="field field-sm db-mono" disabled={off()} value={values[c.name]} onChange={e => set(e.currentTarget.value)}>
                          <option value="" /><For each={vals()}>{x => <option>{x}</option>}</For>
                        </select>
                      )}
                    </Match>
                    <Match when={/text|json/.test(c.dataType)}>
                      <textarea class="field db-mono" rows={3} disabled={off()} value={values[c.name]} onInput={e => set(e.currentTarget.value)} />
                    </Match>
                  </Switch>
                  <div class="db-row-wrap is-tight helper">
                    <Show when={c.nullable}><Check checked={nulls().has(c.name)} onChange={on => setNulls(s => toggled(s, c.name, on))}>NULL</Check></Show>
                    <Show when={!row && (c.auto || c.default !== null)}>
                      <Check checked={skip().has(c.name)} onChange={on => setSkip(s => toggled(s, c.name, on))}>{c.auto ? 'Automatic' : 'Use default'}</Check>
                    </Show>
                  </div>
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </DbModal>
  );
}

// ---- structure ----
function Structure(props: {
  workspaceId: string; engine: SqlEngine; db: string; table: Table; onChanged: () => void; onDrop: () => void; onRenamed: (n: string) => void;
}) {
  const api = () => dbApi(props.workspaceId);
  const [colDialog, setColDialog] = createSignal<{ column: Column | null } | null>(null);
  const [indexDialog, setIndexDialog] = createSignal(false);
  const [renaming, setRenaming] = createSignal(false);
  const [dropCol, setDropCol] = createSignal<string | null>(null);
  const alter = async (ops: AlterOp[]) => {
    const r = await api().alterTable(props.engine, props.db, props.table.name, ops);
    toast.success(r.statements.length === 1 ? r.statements[0] : `${r.statements.length} changes applied`);
    props.onChanged();
  };
  const isView = () => props.table.type === 'view';
  return (
    <div class="db-scroll-y">
      <div class="db-page is-full">
        <Show when={!isView()}>
          <div class="db-row-wrap">
            <Button size="sm" onClick={() => setColDialog({ column: null })}><PlusIcon />Add column</Button>
            <Button size="sm" variant="outline" onClick={() => setIndexDialog(true)}><ZapIcon />Add index</Button>
            <Button size="sm" variant="outline" onClick={() => setRenaming(true)}><PencilIcon />Rename table</Button>
            <Button size="sm" variant="ghost" class="danger-text db-push" onClick={() => props.onDrop()}><Trash2Icon />Drop table</Button>
          </div>
        </Show>
        <section class="db-section">
          <h3 class="lp-label">Columns</h3>
          <div class="db-card is-flush">
            <table class="db-structure">
              <thead><tr><For each={['Name', 'Type', 'Null', 'Default', 'Key', '']}>{h => <th>{h}</th>}</For></tr></thead>
              <tbody>
                <For each={props.table.columns}>
                  {c => (
                    <tr class="db-hover-row">
                      <td class="db-mono db-strong">{c.name}</td>
                      <td class="db-mono">{c.type}</td>
                      <td class="muted db-xs">{c.nullable ? 'yes' : 'no'}</td>
                      <td class="db-mono db-xs"><Show when={c.default !== null} fallback={<span class="helper">–</span>}>{c.default}</Show></td>
                      <td class="db-xs">
                        <span class="db-row-wrap is-tight">
                          <Show when={c.primary}><Badge tone="warn">primary</Badge></Show>
                          <Show when={c.auto}><Badge>auto</Badge></Show>
                          <Show when={c.unique && !c.primary}><Badge>unique</Badge></Show>
                          <Show when={c.fk}>{fk => <Badge tone="brand">→ {fk().table}.{fk().column}</Badge>}</Show>
                        </span>
                      </td>
                      <td class="db-actions-cell">
                        <Show when={!isView()}>
                          <span class="db-hover-actions">
                            <IconButton label={`Change ${c.name}`} onClick={() => setColDialog({ column: c })}><PencilIcon /></IconButton>
                            <IconButton label={`Drop ${c.name}`} danger onClick={() => setDropCol(c.name)}><Trash2Icon /></IconButton>
                          </span>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </section>
        <Show when={!isView()}>
          <section class="db-section">
            <h3 class="lp-label">Indexes</h3>
            <div class="db-card is-flush">
              <Show when={!props.table.indexes.length}><p class="db-hint db-pad">No index.</p></Show>
              <For each={props.table.indexes}>
                {i => (
                  <div class="db-list-row">
                    <span class="db-mono db-strong truncate db-grow">{i.name}</span>
                    <span class="muted db-mono db-xs">({i.columns.join(', ')})</span>
                    <Switch fallback={<Badge>index</Badge>}>
                      <Match when={i.primary}><Badge tone="warn">primary</Badge></Match>
                      <Match when={i.unique}><Badge>unique</Badge></Match>
                    </Switch>
                    <Show when={!i.primary}>
                      <IconButton label={`Drop index ${i.name}`} danger onClick={() => alter([{ op: 'dropIndex', name: i.name }]).catch(e => toast.error((e as Error).message))}>
                        <Trash2Icon />
                      </IconButton>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </section>
        </Show>
      </div>
      <Show when={colDialog()}>
        {d => (
          <ColumnDialog engine={props.engine} column={d().column} onClose={() => setColDialog(null)}
            onSave={def => { const col = d().column; return alter(col ? [{ op: 'modify', name: col.name, column: def }] : [{ op: 'add', column: def }]); }} />
        )}
      </Show>
      <Show when={indexDialog()}>
        <IndexDialog table={props.table} onClose={() => setIndexDialog(false)} onSave={(name, cols, unique) => alter([{ op: 'addIndex', name, columns: cols, unique }])} />
      </Show>
      <Show when={renaming()}>
        <RenameDialog current={props.table.name} onClose={() => setRenaming(false)} onSave={async to => {
          await api().alterTable(props.engine, props.db, props.table.name, [{ op: 'renameTable', to }]);
          toast.success(`Renamed to ${to}`); props.onRenamed(to);
        }} />
      </Show>
      <Show when={dropCol()}>
        {name => (
          <ConfirmTyped title={`Drop column ${name()}?`} message={`Its values in every row of ${props.table.name} are deleted.`} word={name()} action="Drop column"
            onConfirm={() => alter([{ op: 'drop', name: name() }])} onClose={() => setDropCol(null)} />
        )}
      </Show>
    </div>
  );
}

function Badge(props: { children: JSX.Element; tone?: 'warn' | 'brand' }) {
  return <span class={cx('db-badge', props.tone && `is-${props.tone}`)}>{props.children}</span>;
}

function ColumnFields(props: { engine: SqlEngine; value: ColumnDef; onChange: (c: ColumnDef) => void; compact?: boolean }) {
  const set = (p: Partial<ColumnDef>) => props.onChange({ ...props.value, ...p });
  const listId = () => `rv-types-${props.engine}`;
  const flags = [['nullable', 'Null'], ['primary', 'Key'], ['autoIncrement', 'Auto'], ['unique', 'Unique']] as const;
  return (
    <div class="db-column-fields" classList={{ 'is-compact': props.compact }}>
      <input class="field field-sm db-mono" value={props.value.name} onInput={e => set({ name: e.currentTarget.value })} placeholder="column_name" spellcheck={false} />
      <input class="field field-sm db-mono" value={props.value.type} onInput={e => set({ type: e.currentTarget.value })} list={listId()} placeholder="type" spellcheck={false} />
      <datalist id={listId()}><For each={TYPES[props.engine]}>{t => <option value={t} />}</For></datalist>
      <input class="field field-sm db-mono" value={props.value.default ?? ''} onInput={e => set({ default: e.currentTarget.value || null })} placeholder="default" spellcheck={false} />
      <div class="db-column-flags">
        <For each={flags}>{([k, l]) => <Check checked={!!props.value[k]} onChange={on => set({ [k]: on })}>{l}</Check>}</For>
      </div>
    </div>
  );
}

function CreateTable(props: { workspaceId: string; engine: SqlEngine; db: string; onClose: () => void; onDone: (name: string) => void }) {
  const api = () => dbApi(props.workspaceId);
  const engine = untrack(() => props.engine);
  const idType = engine === 'mariadb' ? 'BIGINT UNSIGNED' : engine === 'postgres' ? 'bigint' : 'INTEGER';
  const ts = engine === 'mariadb' ? 'TIMESTAMP' : engine === 'postgres' ? 'timestamp' : 'DATETIME';
  const [name, setName] = createSignal('');
  const [cols, setCols] = createSignal<ColumnDef[]>([
    { name: 'id', type: idType, primary: true, autoIncrement: true },
    { name: 'name', type: engine === 'postgres' ? 'varchar(255)' : 'VARCHAR(255)' },
    { name: 'created_at', type: ts, nullable: true, default: 'CURRENT_TIMESTAMP' },
  ]);
  const [preview, setPreview] = createSignal('');
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal(false);
  const named = () => cols().filter(c => c.name.trim());
  // The API writes the CREATE TABLE as the person types, so mistakes show before anything runs.
  createEffect(() => {
    const n = name().trim();
    const c = named();
    if (!n) { setPreview(''); return; }
    const t = setTimeout(() => api().createTable(props.engine, props.db, n, c, true)
      .then(r => { setPreview(r.statements[0]); setError(null); })
      .catch(e => { setPreview(''); setError((e as Error).message); }), 250);
    onCleanup(() => clearTimeout(t));
  });
  const create = async () => {
    setPending(true);
    try {
      await api().createTable(props.engine, props.db, name().trim(), named());
      toast.success(`Table ${name()} created`); props.onDone(name().trim()); props.onClose();
    } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal title="New table" wide onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" onClick={create} disabled={!name().trim() || pending() || !!error()}><Show when={pending()}><Spinner /></Show>Create table</Button>
    </>}>
      <Field label="Table name">
        <input class="field db-mono" value={name()} onInput={e => setName(e.currentTarget.value)} placeholder="customers" spellcheck={false} />
      </Field>
      <div class="db-stack">
        <div class="db-columns-head"><span>Column</span><span>Type</span><span>Default</span><span class="db-icon-gap" /></div>
        <Index each={cols()}>
          {(c, i) => (
            <div class="db-row is-top">
              <div class="db-grow">
                <ColumnFields compact engine={props.engine} value={c()} onChange={v => setCols(cs => cs.map((x, j) => (j === i ? v : x)))} />
              </div>
              <IconButton label="Remove column" danger onClick={() => setCols(cs => cs.filter((_, j) => j !== i))}><XIcon /></IconButton>
            </div>
          )}
        </Index>
        <Button size="xs" variant="outline" class="db-fit"
          onClick={() => setCols(cs => [...cs, { name: '', type: props.engine === 'postgres' ? 'text' : 'VARCHAR(255)', nullable: true }])}>
          <PlusIcon />Add column
        </Button>
      </div>
      <Show when={error() && name()}><p class="db-error">{error()}</p></Show>
      <Show when={preview()}><pre class="db-code is-preview">{preview()}</pre></Show>
    </DbModal>
  );
}

function ColumnDialog(props: { engine: SqlEngine; column: Column | null; onClose: () => void; onSave: (c: ColumnDef) => Promise<void> }) {
  const column = untrack(() => props.column);
  const [def, setDef] = createSignal<ColumnDef>(column
    ? { name: column.name, type: column.type, nullable: column.nullable, default: column.default, unique: false }
    : { name: '', type: untrack(() => props.engine) === 'postgres' ? 'text' : 'VARCHAR(255)', nullable: true });
  const [error, setError] = createSignal<string | null>(null);
  const save = async () => { try { await props.onSave(def()); props.onClose(); } catch (e) { setError((e as Error).message); } };
  return (
    <DbModal title={column ? `Change column ${column.name}` : 'Add a column'} onClose={props.onClose}
      description={props.engine === 'sqlite' && column ? 'SQLite cannot change an existing column. Add a new one instead.' : undefined}
      footer={<>
        <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" disabled={!def().name.trim() || !def().type.trim()} onClick={save}>{column ? 'Apply' : 'Add column'}</Button>
      </>}>
      <ColumnFields engine={props.engine} value={def()} onChange={setDef} />
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

function IndexDialog(props: { table: Table; onClose: () => void; onSave: (name: string, cols: string[], unique: boolean) => Promise<void> }) {
  const [cols, setCols] = createSignal<string[]>([]);
  const [unique, setUnique] = createSignal(false);
  const [name, setName] = createSignal('');
  const [error, setError] = createSignal<string | null>(null);
  const auto = () => `${props.table.name.replace(/\W/g, '_')}_${cols().join('_')}_${unique() ? 'unique' : 'index'}`;
  const save = async () => { try { await props.onSave(name() || auto(), cols(), unique()); props.onClose(); } catch (e) { setError((e as Error).message); } };
  return (
    <DbModal title="Add an index" description="Indexes make lookups on these columns fast; a unique index also refuses duplicates." onClose={props.onClose}
      footer={<><Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button><Button size="sm" disabled={!cols().length} onClick={save}>Add index</Button></>}>
      <Field label="Columns (in order)">
        <div class="db-row-wrap is-tight">
          <For each={props.table.columns}>
            {c => (
              <button type="button" class="db-pill" classList={{ 'is-active': cols().includes(c.name) }}
                onClick={() => setCols(cs => (cs.includes(c.name) ? cs.filter(x => x !== c.name) : [...cs, c.name]))}>
                <Show when={cols().includes(c.name)}><span class="db-pill-num">{cols().indexOf(c.name) + 1}</span></Show>{c.name}
              </button>
            )}
          </For>
        </div>
      </Field>
      <Check checked={unique()} onChange={setUnique}>Unique</Check>
      <Field label="Name"><input class="field field-sm db-mono" value={name()} onInput={e => setName(e.currentTarget.value)} placeholder={auto()} /></Field>
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

function RenameDialog(props: { current: string; onClose: () => void; onSave: (to: string) => Promise<void> }) {
  const [to, setTo] = createSignal(untrack(() => props.current));
  const [error, setError] = createSignal<string | null>(null);
  return (
    <DbModal title={`Rename ${props.current}`} onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button size="sm" disabled={!to().trim() || to() === props.current}
        onClick={() => props.onSave(to().trim()).then(props.onClose).catch(e => setError((e as Error).message))}>Rename</Button>
    </>}>
      <input class="field db-mono" value={to()} onInput={e => setTo(e.currentTarget.value)} aria-label="New name" />
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

function ImportDialog(props: {
  workspaceId: string; engine: SqlEngine; db: string; tables: string[]; initial: string | null; onDone: () => void; onClose: () => void;
}) {
  const [file, setFile] = createSignal<{ name: string; text: string } | null>(null);
  const [table, setTable] = createSignal(untrack(() => props.initial ?? props.tables[0] ?? ''));
  const [skipAuto, setSkipAuto] = createSignal(true);
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const csv = () => !!file() && /\.(csv|tsv|txt)$/i.test(file()!.name);
  const go = async () => {
    const f = file();
    if (!f) return;
    setPending(true); setError(null);
    try {
      const api = dbApi(props.workspaceId);
      if (csv()) {
        const r = await api.importCsv(props.engine, props.db, table(), f.text, skipAuto());
        toast.success(`${r.inserted} rows imported into ${table()}${r.skippedColumns.length ? ` (ignored: ${r.skippedColumns.join(', ')})` : ''}`);
      } else {
        await api.importSql(props.engine, props.db, f.text);
        toast.success(`${f.name} imported`);
      }
      props.onDone(); props.onClose();
    } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal title="Import" description="A .sql dump runs as one script in this database. A .csv file adds rows to a table: its first line names the columns." onClose={props.onClose}
      footer={<>
        <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
        <Button size="sm" disabled={!file() || pending() || (csv() && !table())} onClick={go}><Show when={pending()} fallback={<FileUpIcon />}><Spinner /></Show>Import</Button>
      </>}>
      <Button variant="outline" size="sm" class="db-fit" onClick={() => pickFile('.sql,.csv,.tsv,.txt').then(f => f && setFile(f)).catch(e => setError((e as Error).message))}>
        <FileUpIcon />{file()?.name ?? 'Choose a .sql or .csv file'}
      </Button>
      <Show when={file()}>{f => <pre class="db-code is-preview">{f().text.slice(0, 1500)}{f().text.length > 1500 ? '\n…' : ''}</pre>}</Show>
      <Show when={csv()}>
        <Field label="Into table">
          <select class="field field-sm" value={table()} onChange={e => setTable(e.currentTarget.value)}><For each={props.tables}>{t => <option>{t}</option>}</For></select>
        </Field>
        <Check checked={skipAuto()} onChange={setSkipAuto}>Let the database number the rows (ignore the id column of the file)</Check>
      </Show>
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}
