// Connection details, live usage and limits of one engine.
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, FileCode2, Loader2, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { DbApi, EngineState } from './api';
import { InfoRow } from './ui';

export function ConnectionView({ state, api, onStart, onShowEnv }: { state: EngineState; api: DbApi; onStart?: () => void; onShowEnv: () => void }) {
  const sqlite = state.engine === 'sqlite';
  const usage = useQuery({
    queryKey: ['db-usage', state.engine, state.status, api],
    queryFn: () => api.usage(state.engine),
    enabled: state.status === 'running',
    refetchInterval: 5000,
  });
  const i = state.info;
  const u = usage.data;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto grid max-w-3xl gap-5 p-6">
        {state.status === 'starting' || state.status === 'downloading' ? (
          <Notice tone="busy" icon={<Loader2 className="animate-spin" />}>
            {state.status === 'downloading' ? `Downloading the ${state.name} image (first time on this server)…` : `${state.name} is starting. The first start prepares its data folder and takes a few seconds.`}
          </Notice>
        ) : state.status === 'error' ? (
          <Notice tone="bad" icon={<AlertTriangle />} action={onStart && <Button size="sm" variant="outline" onClick={onStart}><Play />Try again</Button>}>
            {state.error ?? `${state.name} stopped with an error.`}
          </Notice>
        ) : state.status === 'stopped' ? (
          <Notice tone="" icon={<Play />} action={onStart && <Button size="sm" onClick={onStart}><Play />Start</Button>}>
            {state.name} is stopped. Databases stop with the workspace and start again when you open it.
          </Notice>
        ) : null}

        <section className="grid gap-2">
          <h3 className="lp-label">Connect from your code</h3>
          <div className="bg-layer rounded-(--r-md) border px-3 py-2">
            {sqlite ? (
              <>
                <InfoRow label="File" value={i.database} />
                <InfoRow label="Laravel" value="DB_CONNECTION=sqlite" />
                <InfoRow label="Prisma" value={`file:${i.database}`} />
              </>
            ) : (
              <>
                <InfoRow label="Host" value={i.host} />
                <InfoRow label="Port" value={String(i.port)} />
                <InfoRow label="User" value={i.user} />
                <InfoRow label="Password" value={i.password} secret />
                <InfoRow label={state.engine === 'redis' ? 'Database' : 'Database'} value={i.database} />
                <InfoRow label="URL" value={i.url} secret />
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={onShowEnv}><FileCode2 />Settings for .env</Button>
            {!sqlite && <span className="text-helper text-xs">Only programs inside this workspace can reach it: no port is open to the internet.</span>}
          </div>
        </section>

        {!sqlite && state.limits && (
          <section className="grid gap-2">
            <h3 className="lp-label">Resources</h3>
            <div className="bg-layer grid gap-3 rounded-(--r-md) border p-3 sm:grid-cols-3">
              <Meter label="Memory" used={u?.memoryMb ?? null} total={state.limits.memoryMb} unit="MB" />
              <Meter label="Disk" used={u?.disk?.usedMb ?? null} total={u?.disk?.sizeMb ?? state.limits.diskMb} unit="MB" note={state.limits.diskCapped ? 'hard cap' : 'not capped'} />
              <div className="grid content-start gap-1 text-xs">
                <span className="text-muted-foreground">CPU and processes</span>
                <span className="font-mono text-[12px]">{state.limits.cpus} CPU · {u?.pids ?? '–'} / {state.limits.pids} processes</span>
                {state.image && <span className="text-helper truncate">Image {state.image}</span>}
              </div>
            </div>
          </section>
        )}
        {sqlite && u?.disk && <p className="text-helper text-xs">File size: {u.disk.usedMb} MB</p>}
      </div>
    </div>
  );
}

function Notice({ tone, icon, children, action }: { tone: string; icon: React.ReactNode; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className={cn('flex items-center gap-3 rounded-(--r-md) border p-3 text-[13px] [&>svg]:size-4 [&>svg]:shrink-0', tone === 'bad' ? 'border-(--bad)/40 text-destructive' : tone === 'busy' ? 'text-brand' : 'text-muted-foreground')}>
      {icon}<span className="min-w-0 flex-1 break-words">{children}</span>{action}
    </div>
  );
}

function Meter({ label, used, total, unit, note }: { label: string; used: number | null; total: number; unit: string; note?: string }) {
  const pct = used === null || !total ? 0 : Math.min(100, Math.round((used / total) * 100));
  return (
    <div className="grid content-start gap-1.5 text-xs">
      <span className="text-muted-foreground flex justify-between"><span>{label}</span>{note && <span className="text-helper">{note}</span>}</span>
      <span className="bg-background h-1.5 overflow-hidden rounded-full border"><span className={cn('block h-full', pct > 90 ? 'bg-(--bad)' : pct > 75 ? 'bg-(--warn-fill)' : 'bg-brand')} style={{ width: `${pct}%` }} /></span>
      <span className="font-mono text-[12px] tabular-nums">{used === null ? '–' : used} / {total} {unit}</span>
    </div>
  );
}
