// Small building blocks of the Databases panel, on the app's component set and design tokens.
import { createSignal, For, Index, Show, type JSX } from 'solid-js';
import { siMariadb, siMongodb, siPostgresql, siRedis, siSqlite } from 'simple-icons';
import { CheckIcon, CopyIcon as CopyGlyph, DownloadIcon, EyeIcon, EyeOffIcon, Loader2Icon } from 'lucide-solid';
import { Button, Modal, Tooltip, buttonClass } from '@/components/ui';
import { cx } from '@/lib/utils';
import { saveBlob, type EngineId, type Result, type Status } from './api';
import './db.css';

const ICONS: Record<EngineId, { path: string; hex: string; dark?: string }> = {
  mariadb: { path: siMariadb.path, hex: siMariadb.hex, dark: 'C0765A' },
  postgres: { path: siPostgresql.path, hex: siPostgresql.hex },
  mongo: { path: siMongodb.path, hex: siMongodb.hex },
  redis: { path: siRedis.path, hex: siRedis.hex },
  sqlite: { path: siSqlite.path, hex: siSqlite.hex, dark: '74A7D6' },
};

export const ENGINE_NAMES: Record<EngineId, string> = { mariadb: 'MariaDB', postgres: 'PostgreSQL', mongo: 'MongoDB', redis: 'Redis', sqlite: 'SQLite' };
export const ENGINE_BLURB: Record<EngineId, string> = {
  mariadb: 'MySQL-compatible SQL. Laravel, WordPress, most PHP apps.',
  postgres: 'Advanced SQL. Django, Rails, Prisma, Supabase-style apps.',
  mongo: 'JSON documents. Node.js and Mongoose apps.',
  redis: 'In-memory keys. Caches, queues, sessions.',
  sqlite: 'A single file in database/. No server to run.',
};

/** The engine's brand mark on a small tile; `size` is "sm" (28px), default (32px), "lg" (40px). */
export function EngineLogo(props: { engine: EngineId; size?: 'sm' | 'lg'; class?: string }) {
  const icon = () => ICONS[props.engine];
  return (
    <span class={cx('db-logo', props.size && `is-${props.size}`, props.class)} aria-hidden="true">
      <svg viewBox="0 0 24 24" style={{ '--logo': `#${icon().hex}`, '--logo-dark': `#${icon().dark ?? icon().hex}` }}>
        <path d={icon().path} />
      </svg>
    </span>
  );
}

const STATUS_WORD: Record<Status, string> = {
  running: 'Running', starting: 'Starting', downloading: 'Downloading', stopping: 'Stopping', removing: 'Removing', stopped: 'Stopped', error: 'Error',
};
const STATUS_TONE: Record<Status, string> = { running: 'ok', starting: 'busy', downloading: 'busy', stopping: 'warn', removing: 'warn', stopped: '', error: 'bad' };
export const busy = (s: Status) => s === 'starting' || s === 'downloading' || s === 'stopping' || s === 'removing';

export function StatusBadge(props: { status: Status; class?: string }) {
  return (
    <span class={cx('db-status', props.class)}>
      <span class={cx('lp-dot', STATUS_TONE[props.status], busy(props.status) && 'db-pulse')} />{STATUS_WORD[props.status]}
    </span>
  );
}

/** Classes of the panel's small square icon buttons, for menu triggers that are not a <Button>. */
export const iconButtonClass = (extra?: string) => buttonClass('ghost', 'icon-sm', cx('db-icon-btn', extra));

export function IconButton(props: {
  label: string; onClick?: () => void; children: JSX.Element; disabled?: boolean; danger?: boolean; active?: boolean; class?: string;
}) {
  return (
    <Tooltip content={props.label}>
      <button
        type="button" aria-label={props.label} onClick={() => props.onClick?.()} disabled={props.disabled}
        class={iconButtonClass(cx(props.danger && 'is-danger', props.active && 'is-active', props.class))}
      >{props.children}</button>
    </Tooltip>
  );
}

/** Copies `text`; the icon turns into a check for a moment. */
export function CopyIcon(props: { text: string; label?: string }) {
  const [done, setDone] = createSignal(false);
  const copy = () => navigator.clipboard?.writeText(props.text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => {});
  return (
    <IconButton label={done() ? 'Copied' : props.label ?? 'Copy'} onClick={copy}>
      <Show when={done()} fallback={<CopyGlyph />}><CheckIcon class="db-ok-icon" /></Show>
    </IconButton>
  );
}

/** One line of connection info: label, value in mono, copy (and show/hide for secrets). */
export function InfoRow(props: { label: string; value: string; secret?: boolean }) {
  const [shown, setShown] = createSignal(!props.secret);
  return (
    <div class="db-info-row">
      <span class="db-info-label">{props.label}</span>
      <code class="db-info-value truncate" title={shown() ? props.value : undefined}>
        {shown() ? props.value : '•'.repeat(Math.min(16, props.value.length))}
      </code>
      <Show when={props.secret}>
        <IconButton label={shown() ? 'Hide' : 'Show'} onClick={() => setShown(s => !s)}>
          <Show when={shown()} fallback={<EyeIcon />}><EyeOffIcon /></Show>
        </IconButton>
      </Show>
      <CopyIcon text={props.value} label={`Copy ${props.label.toLowerCase()}`} />
    </div>
  );
}

export interface TabDef<T extends string> { id: T; label: string; icon?: JSX.Element }

/** The workbench's tab strip, with optional actions on the right. */
export function Tabs<T extends string>(props: { tabs: TabDef<T>[]; value: T; onChange: (t: T) => void; right?: JSX.Element }) {
  return (
    <div class="db-tabs" role="tablist">
      <For each={props.tabs}>
        {t => (
          <button
            type="button" role="tab" aria-selected={props.value === t.id} onClick={() => props.onChange(t.id)}
            class="db-tab" classList={{ 'is-active': props.value === t.id }}
          >{t.icon}{t.label}</button>
        )}
      </For>
      <span class="db-spacer" />
      <Show when={props.right}><div class="db-tabs-right">{props.right}</div></Show>
    </div>
  );
}

/** The app's Modal at the panel's two widths. */
export function DbModal(props: {
  title: string; description?: string; onClose: () => void; children?: JSX.Element; footer?: JSX.Element; wide?: boolean;
}) {
  return (
    <Modal title={props.title} description={props.description} onClose={props.onClose} footer={props.footer}
      class={cx('db-modal', props.wide && 'is-wide')}>
      {props.children}
    </Modal>
  );
}

/** Destructive confirmation: the person types the name of what goes away. */
export function ConfirmTyped(props: {
  title: string; message: string; word: string; action: string; onConfirm: () => Promise<unknown> | void; onClose: () => void;
}) {
  const [typed, setTyped] = createSignal('');
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const go = async () => {
    setPending(true); setError(null);
    try { await props.onConfirm(); props.onClose(); } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <DbModal title={props.title} description={props.message} onClose={props.onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={props.onClose}>Cancel</Button>
      <Button variant="danger" size="sm" disabled={typed() !== props.word || pending()} onClick={go}>{props.action}</Button>
    </>}>
      <label class="db-field">
        <span class="muted">Type <code class="db-word">{props.word}</code> to confirm</span>
        <input
          class="field db-mono-field" value={typed()} onInput={e => setTyped(e.currentTarget.value)} spellcheck={false} autocomplete="off"
          onKeyDown={e => { if (e.key === 'Enter' && typed() === props.word) void go(); }}
        />
      </label>
      <Show when={error()}><p class="db-error">{error()}</p></Show>
    </DbModal>
  );
}

export function Empty(props: { icon?: JSX.Element; title: string; children?: JSX.Element; action?: JSX.Element }) {
  return (
    <div class="db-empty">
      <Show when={props.icon}><div class="db-empty-icon">{props.icon}</div></Show>
      <p class="db-empty-title">{props.title}</p>
      <Show when={props.children}><div class="db-empty-text">{props.children}</div></Show>
      <Show when={props.action}><div class="db-empty-action">{props.action}</div></Show>
    </div>
  );
}

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const RIGHT = new Set(['int', 'number']);

/** Read-only results: sticky header, NULL shown quietly, numbers on the right, export buttons. */
export function ResultGrid(props: { result: Result; name?: string }) {
  const exportAs = (kind: 'csv' | 'json') => {
    const r = props.result;
    const text = kind === 'csv' ? toCsv(r.columns, r.rows) : JSON.stringify(r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))), null, 2);
    saveBlob(new Blob([text], { type: kind === 'csv' ? 'text/csv' : 'application/json' }), `${props.name ?? 'result'}.${kind}`);
  };
  const plural = (n: number) => (n === 1 ? '' : 's');
  return (
    <Show
      when={props.result.columns.length}
      fallback={
        <div class="db-result-done">
          <span class="lp-dot ok" />
          {props.result.affected !== null ? `${props.result.affected} row${plural(props.result.affected)} affected` : 'Done'} in {props.result.ms} ms
        </div>
      }
    >
      <div class="db-result">
        <div class="db-result-bar">
          <span class="lp-dot ok" />
          <span class="db-num">
            {props.result.rows.length} row{plural(props.result.rows.length)}{props.result.truncated ? ' (limit reached, more exist)' : ''} · {props.result.ms} ms
          </span>
          <span class="db-spacer" />
          <Button variant="ghost" size="xs" onClick={() => exportAs('csv')}><DownloadIcon />CSV</Button>
          <Button variant="ghost" size="xs" onClick={() => exportAs('json')}><DownloadIcon />JSON</Button>
        </div>
        <div class="db-scroll">
          <table class="db-grid is-mono">
            <thead>
              <tr>
                <th class="db-rownum">#</th>
                <For each={props.result.columns}>{c => <th>{c}</th>}</For>
              </tr>
            </thead>
            <tbody>
              <For each={props.result.rows}>
                {(row, ri) => (
                  <tr>
                    <td class="db-rownum">{ri() + 1}</td>
                    <Index each={row}>
                      {(v, ci) => (
                        <td
                          class="db-cell truncate"
                          classList={{ 'is-num': RIGHT.has(props.result.types[ci]), 'is-null': v() === null }}
                          title={cellText(v())}
                        >{cellText(v())}</td>
                      )}
                    </Index>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </div>
    </Show>
  );
}

export function toCsv(names: string[], rows: unknown[][]) {
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [names.map(esc).join(','), ...rows.map(r => r.map(esc).join(','))].join('\n') + '\n';
}

/** Reads a picked file as text (imports). Rejects files over 20 MB. */
export function pickFile(accept: string): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      if (f.size > 20 * 1024 * 1024) return reject(new Error('Files up to 20 MB can be imported.'));
      resolve({ name: f.name, text: await f.text() });
    };
    input.click();
  });
}

export function Field(props: { label: string; children: JSX.Element; hint?: string }) {
  return (
    <label class="db-field">
      <span class="db-field-label">{props.label}</span>
      {props.children}
      <Show when={props.hint}><span class="helper">{props.hint}</span></Show>
    </label>
  );
}

/** A small checkbox with its label, used across the panel's forms. */
export function Check(props: { checked: boolean; onChange: (checked: boolean) => void; children: JSX.Element; class?: string }) {
  return (
    <label class={cx('db-check', props.class)}>
      <input type="checkbox" checked={props.checked} onChange={e => props.onChange(e.currentTarget.checked)} />
      {props.children}
    </label>
  );
}

/** A spinner icon for busy buttons and rows. */
export function Spinner(props: { class?: string }) {
  return <Loader2Icon class={cx('spin', props.class)} />;
}
