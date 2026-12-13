// Connection details, live usage and limits of one engine.
import { createAsync, revalidate } from '@solidjs/router';
import { AlertTriangleIcon, FileCode2Icon, PlayIcon } from 'lucide-solid';
import { Match, onCleanup, Show, Switch, type JSX } from 'solid-js';
import { Button } from '@/components/ui';
import { cx } from '@/lib/utils';
import type { EngineState } from './api';
import { settle, usageQuery } from './queries';
import { InfoRow, Spinner } from './ui';

export function ConnectionView(props: { state: EngineState; workspaceId: string; onStart?: () => void; onShowEnv: () => void }) {
  const sqlite = () => props.state.engine === 'sqlite';
  const running = () => props.state.status === 'running';
  const usage = createAsync(async () => (running() ? (await settle(usageQuery(props.workspaceId, props.state.engine, props.state.status))).value : undefined));
  const timer = setInterval(() => { if (running()) void revalidate(usageQuery.keyFor(props.workspaceId, props.state.engine, props.state.status)); }, 5000);
  onCleanup(() => clearInterval(timer));
  const u = () => usage.latest;
  const i = () => props.state.info;

  return (
    <div class="db-scroll-y">
      <div class="db-page">
        <Switch>
          <Match when={props.state.status === 'starting' || props.state.status === 'downloading'}>
            <Notice tone="busy" icon={<Spinner />}>
              {props.state.status === 'downloading'
                ? `Downloading the ${props.state.name} image (first time on this server)…`
                : `${props.state.name} is starting. The first start prepares its data folder and takes a few seconds.`}
            </Notice>
          </Match>
          <Match when={props.state.status === 'error'}>
            <Notice tone="bad" icon={<AlertTriangleIcon />} action={props.onStart && <Button size="sm" variant="outline" onClick={() => props.onStart?.()}><PlayIcon />Try again</Button>}>
              {props.state.error ?? `${props.state.name} stopped with an error.`}
            </Notice>
          </Match>
          <Match when={props.state.status === 'stopped'}>
            <Notice icon={<PlayIcon />} action={props.onStart && <Button size="sm" onClick={() => props.onStart?.()}><PlayIcon />Start</Button>}>
              {props.state.name} is stopped. Databases stop with the workspace and start again when you open it.
            </Notice>
          </Match>
        </Switch>

        <section class="db-section">
          <h3 class="lp-label">Connect from your code</h3>
          <div class="db-card db-info">
            <Show
              when={sqlite()}
              fallback={<>
                <InfoRow label="Host" value={i().host} />
                <InfoRow label="Port" value={String(i().port)} />
                <InfoRow label="User" value={i().user} />
                <InfoRow label="Password" value={i().password} secret />
                <InfoRow label="Database" value={i().database} />
                <InfoRow label="URL" value={i().url} secret />
              </>}
            >
              <InfoRow label="File" value={i().database} />
              <InfoRow label="Laravel" value="DB_CONNECTION=sqlite" />
              <InfoRow label="Prisma" value={`file:${i().database}`} />
            </Show>
          </div>
          <div class="db-row-wrap">
            <Button variant="outline" size="sm" onClick={() => props.onShowEnv()}><FileCode2Icon />Settings for .env</Button>
            <Show when={!sqlite()}><span class="db-hint">Only programs inside this workspace can reach it: no port is open to the internet.</span></Show>
          </div>
        </section>

        <Show when={!sqlite() && props.state.limits}>
          {limits => (
            <section class="db-section">
              <h3 class="lp-label">Resources</h3>
              <div class="db-card db-meters">
                <Meter label="Memory" used={u()?.memoryMb ?? null} total={limits().memoryMb} unit="MB" />
                <Meter label="Disk" used={u()?.disk?.usedMb ?? null} total={u()?.disk?.sizeMb ?? limits().diskMb} unit="MB" note={limits().diskCapped ? 'hard cap' : 'not capped'} />
                <div class="db-meter">
                  <span class="muted">CPU and processes</span>
                  <span class="db-mono-sm">{limits().cpus} CPU · {u()?.pids ?? '–'} / {limits().pids} processes</span>
                  <Show when={props.state.image}><span class="helper truncate">Image {props.state.image}</span></Show>
                </div>
              </div>
            </section>
          )}
        </Show>
        <Show when={sqlite() && u()?.disk}>{disk => <p class="db-hint">File size: {disk().usedMb} MB</p>}</Show>
      </div>
    </div>
  );
}

function Notice(props: { tone?: 'bad' | 'busy'; icon: JSX.Element; children: JSX.Element; action?: JSX.Element }) {
  return (
    <div class={cx('db-notice', props.tone && `is-${props.tone}`)}>
      {props.icon}<span class="db-notice-text">{props.children}</span>{props.action}
    </div>
  );
}

function Meter(props: { label: string; used: number | null; total: number; unit: string; note?: string }) {
  const pct = () => (props.used === null || !props.total ? 0 : Math.min(100, Math.round((props.used / props.total) * 100)));
  return (
    <div class="db-meter">
      <span class="db-meter-head"><span class="muted">{props.label}</span><Show when={props.note}><span class="helper">{props.note}</span></Show></span>
      <span class="db-meter-track">
        <span class="db-meter-fill" classList={{ 'is-bad': pct() > 90, 'is-warn': pct() > 75 && pct() <= 90 }} style={{ width: `${pct()}%` }} />
      </span>
      <span class="db-mono-sm db-num">{props.used === null ? '–' : props.used} / {props.total} {props.unit}</span>
    </div>
  );
}
