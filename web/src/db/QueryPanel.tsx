// The SQL editor: CodeMirror, run (Ctrl/Cmd+Enter), explain, results per statement, history.
import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { History, ListTree, Loader2, Play, Trash2 } from 'lucide-react';
import { CodeEditor } from '../CodeEditor';
import { useEditorPrefs } from '../prefs';
import { mod } from '../workbench/keys';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { cn } from '@/lib/utils';
import { history, type DbApi, type QueryReply, type SqlEngine } from './api';
import { ResultGrid, selectClass } from './ui';

const LIMITS = [100, 500, 1000, 5000];

export function QueryPanel({ api, engine, db, ws, text, onText, onChanged }: {
  api: DbApi; engine: SqlEngine; db: string; ws: string; text: string; onText: (t: string) => void; onChanged: () => void;
}) {
  const prefs = useEditorPrefs();
  const [limit, setLimit] = useState(500);
  const [active, setActive] = useState(0);
  const h = history(ws, engine);
  const [past, setPast] = useState(h.list);
  const run = useMutation({
    mutationFn: ({ sql, explain }: { sql: string; explain: boolean }) => api.query(engine, db, sql, limit, explain),
    onSuccess: (r: QueryReply, v) => {
      setActive(Math.max(0, r.results.length - 1));
      if (!v.explain) { h.add(v.sql.trim(), db); setPast(h.list()); }
      // Anything other than a plain read may have changed tables.
      if (!/^\s*(select|show|explain|with|pragma)\b/i.test(v.sql)) onChanged();
    },
  });
  const go = (explain = false) => { if (text.trim() && !run.isPending) run.mutate({ sql: text, explain }); };
  useEffect(() => { setActive(0); }, [db]);
  const data = run.data;

  return (
    <ResizablePanelGroup orientation="vertical" id="rv-db-query" className="h-full">
      <ResizablePanel id="sql" defaultSize="45%" minSize={90}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex h-10 shrink-0 items-center gap-1.5 border-b px-2">
            <Button size="sm" className="h-7" onClick={() => go()} disabled={run.isPending || !text.trim()} title={`Run (${mod}+Enter)`}>
              {run.isPending ? <Loader2 className="animate-spin" /> : <Play className="fill-current" />}Run
            </Button>
            <Button size="sm" variant="outline" className="h-7" onClick={() => go(true)} disabled={run.isPending || !text.trim()}><ListTree />Explain</Button>
            <select className={cn(selectClass, 'h-7')} value={limit} onChange={e => setLimit(Number(e.target.value))} aria-label="Row limit">
              {LIMITS.map(l => <option key={l} value={l}>Up to {l} rows</option>)}
            </select>
            <span className="flex-1" />
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button size="sm" variant="ghost" className="h-7"><History />History</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-96 w-[28rem] overflow-y-auto">
                <DropdownMenuLabel className="text-helper text-xs font-normal">Recent queries in this workspace</DropdownMenuLabel>
                {past.length === 0 && <DropdownMenuItem disabled>Nothing yet</DropdownMenuItem>}
                {past.map(p => (
                  <DropdownMenuItem key={p.at} onSelect={() => onText(p.sql)} className="grid gap-0.5">
                    <code className="truncate font-mono text-[12px]">{p.sql.replace(/\s+/g, ' ')}</code>
                    <span className="text-helper text-[11px]">{p.db} · {new Date(p.at).toLocaleString()}</span>
                  </DropdownMenuItem>
                ))}
                {past.length > 0 && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => { h.clear(); setPast([]); }}><Trash2 />Clear history</DropdownMenuItem></>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="min-h-0 flex-1">
            <CodeEditor fileKey={`sql-${engine}`} value={text} mode="sql" onChange={onText} onRun={() => go()} fontSize={prefs.fontSize} wrap={prefs.wrap} />
          </div>
        </div>
      </ResizablePanel>
      <ResizableHandle />
      <ResizablePanel id="results" minSize={80}>
        <div className="flex h-full min-h-0 flex-col" aria-live="polite">
          {run.error && <p className="text-destructive border-b p-3 font-mono text-xs">{run.error.message}</p>}
          {!data && !run.error && !run.isPending && <p className="text-helper p-4 text-xs">Results show here. Several statements run one after the other; each gets its own result.</p>}
          {run.isPending && <p className="text-muted-foreground flex items-center gap-2 p-4 text-xs"><Loader2 className="size-3.5 animate-spin" />Running…</p>}
          {data && !run.isPending && (
            <>
              {data.results.length > 1 && (
                <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2">
                  {data.results.map((r, i) => (
                    <button key={i} type="button" onClick={() => setActive(i)} title={r.statement}
                      className={cn('h-6 shrink-0 rounded-(--r-sm) px-2 text-xs', i === active ? 'bg-brand-soft text-brand font-semibold' : 'text-muted-foreground hover:bg-layer-hover')}>
                      {i + 1}. {r.columns.length ? `${r.rows.length} rows` : r.affected !== null ? `${r.affected} affected` : 'done'}
                    </button>
                  ))}
                </div>
              )}
              {data.error && (
                <div className="text-destructive border-b p-3 text-xs">
                  <p className="font-semibold">Statement {data.error.index + 1} failed: {data.error.message}</p>
                  <code className="text-muted-foreground mt-1 block truncate font-mono">{data.error.statement}</code>
                </div>
              )}
              <div className="min-h-0 flex-1">{data.results[active] && <ResultGrid result={data.results[active]} name="query" />}</div>
            </>
          )}
        </div>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
