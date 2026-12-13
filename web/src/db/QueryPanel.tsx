// The SQL editor: CodeMirror, run (Ctrl/Cmd+Enter), explain, results per statement, history.
import { HistoryIcon, ListTreeIcon, PlayIcon, Trash2Icon } from 'lucide-solid';
import { createEffect, createSignal, For, on, Show } from 'solid-js';
import { Button, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Panel, PanelGroup, ResizeHandle, buttonClass } from '@/components/ui';
import { CodeEditor } from '../CodeEditor';
import { editorPrefs } from '../prefs';
import { mod } from '../workbench/keys';
import { dbApi, history, type QueryReply, type SqlEngine } from './api';
import { ResultGrid, Spinner } from './ui';

const LIMITS = [100, 500, 1000, 5000];

export function QueryPanel(props: {
  workspaceId: string; engine: SqlEngine; db: string; text: string; onText: (t: string) => void; onChanged: () => void;
}) {
  const api = () => dbApi(props.workspaceId);
  const h = () => history(props.workspaceId, props.engine);
  const [limit, setLimit] = createSignal(500);
  const [active, setActive] = createSignal(0);
  const [past, setPast] = createSignal(h().list());
  const [pending, setPending] = createSignal(false);
  const [data, setData] = createSignal<QueryReply | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  const go = async (explain = false) => {
    const sql = props.text;
    if (!sql.trim() || pending()) return;
    setPending(true); setError(null);
    try {
      const r = await api().query(props.engine, props.db, sql, limit(), explain);
      setData(r);
      setActive(Math.max(0, r.results.length - 1));
      if (!explain) { h().add(sql.trim(), props.db); setPast(h().list()); }
      // Anything other than a plain read may have changed tables.
      if (!/^\s*(select|show|explain|with|pragma)\b/i.test(sql)) props.onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
    }
  };
  createEffect(on(() => props.db, () => setActive(0), { defer: true }));
  const label = (r: QueryReply['results'][number]) => (r.columns.length ? `${r.rows.length} rows` : r.affected !== null ? `${r.affected} affected` : 'done');

  return (
    <PanelGroup orientation="vertical">
      <Panel id="sql" defaultSize="45%" minSize={90}>
        <div class="db-col">
          <div class="db-toolbar">
            <Button size="xs" class="db-btn-7" onClick={() => void go()} disabled={pending() || !props.text.trim()} title={`Run (${mod}+Enter)`}>
              <Show when={pending()} fallback={<PlayIcon class="db-filled" />}><Spinner /></Show>Run
            </Button>
            <Button size="xs" variant="outline" class="db-btn-7" onClick={() => void go(true)} disabled={pending() || !props.text.trim()}><ListTreeIcon />Explain</Button>
            <select class="field field-sm db-auto db-select-7" value={limit()} onChange={e => setLimit(Number(e.currentTarget.value))} aria-label="Row limit">
              <For each={LIMITS}>{l => <option value={l}>Up to {l} rows</option>}</For>
            </select>
            <span class="db-spacer" />
            <Menu placement="bottom-end">
              <MenuTrigger class={buttonClass('ghost', 'xs', 'db-btn-7')}><HistoryIcon />History</MenuTrigger>
              <MenuContent class="db-history-menu">
                <MenuLabel>Recent queries in this workspace</MenuLabel>
                <Show when={past().length} fallback={<MenuItem disabled>Nothing yet</MenuItem>}>
                  <For each={past()}>
                    {p => (
                      <MenuItem onSelect={() => props.onText(p.sql)} class="db-history-item">
                        <code class="truncate">{p.sql.replace(/\s+/g, ' ')}</code>
                        <span class="helper">{p.db} · {new Date(p.at).toLocaleString()}</span>
                      </MenuItem>
                    )}
                  </For>
                  <MenuSeparator />
                  <MenuItem onSelect={() => { h().clear(); setPast([]); }}><Trash2Icon />Clear history</MenuItem>
                </Show>
              </MenuContent>
            </Menu>
          </div>
          <div class="db-fill">
            <CodeEditor fileKey={`sql-${props.engine}`} value={props.text} mode="sql" onChange={t => props.onText(t)} onRun={() => void go()}
              fontSize={editorPrefs().fontSize} wrap={editorPrefs().wrap} />
          </div>
        </div>
      </Panel>
      <ResizeHandle />
      <Panel id="results" minSize={80}>
        <div class="db-col" aria-live="polite">
          <Show when={error()}><p class="db-error db-error-bar is-mono">{error()}</p></Show>
          <Show when={!data() && !error() && !pending()}>
            <p class="db-hint db-pad">Results show here. Several statements run one after the other; each gets its own result.</p>
          </Show>
          <Show when={pending()}><p class="db-loading db-pad"><Spinner />Running…</p></Show>
          <Show when={!pending() && data()}>
            {d => (
              <>
                <Show when={d().results.length > 1}>
                  <div class="db-subtabs">
                    <For each={d().results}>
                      {(r, i) => (
                        <button type="button" onClick={() => setActive(i())} title={r.statement} class="db-subtab" classList={{ 'is-active': i() === active() }}>
                          {i() + 1}. {label(r)}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={d().error}>
                  {err => (
                    <div class="db-error db-error-bar">
                      <p class="db-strong">Statement {err().index + 1} failed: {err().message}</p>
                      <code class="muted truncate db-block">{err().statement}</code>
                    </div>
                  )}
                </Show>
                <div class="db-fill">
                  <Show when={d().results[active()]} keyed>{r => <ResultGrid result={r} name="query" />}</Show>
                </div>
              </>
            )}
          </Show>
        </div>
      </Panel>
    </PanelGroup>
  );
}
