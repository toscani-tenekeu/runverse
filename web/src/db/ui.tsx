// Small building blocks of the Databases panel, on the editor's design tokens.
import { useState, type ReactNode } from 'react';
import { siMariadb, siMongodb, siPostgresql, siRedis, siSqlite } from 'simple-icons';
import { Check, Copy, Download, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { saveBlob, type EngineId, type Result, type Status } from './api';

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

export function EngineLogo({ engine, className }: { engine: EngineId; className?: string }) {
  const i = ICONS[engine];
  return (
    <span className={cn('inline-flex size-8 shrink-0 items-center justify-center rounded-(--r-md) border bg-(--layer-2)', className)} aria-hidden="true">
      <svg viewBox="0 0 24 24" className="size-[58%] fill-(--logo) dark:fill-(--logo-dark)" style={{ ['--logo' as string]: `#${i.hex}`, ['--logo-dark' as string]: `#${i.dark ?? i.hex}` }}>
        <path d={i.path} />
      </svg>
    </span>
  );
}

const STATUS_WORD: Record<Status, string> = {
  running: 'Running', starting: 'Starting', downloading: 'Downloading', stopping: 'Stopping', removing: 'Removing', stopped: 'Stopped', error: 'Error',
};
const STATUS_TONE: Record<Status, string> = { running: 'ok', starting: 'busy', downloading: 'busy', stopping: 'warn', removing: 'warn', stopped: '', error: 'bad' };
export const busy = (s: Status) => s === 'starting' || s === 'downloading' || s === 'stopping' || s === 'removing';

export function StatusBadge({ status, className }: { status: Status; className?: string }) {
  return (
    <span className={cn('text-muted-foreground inline-flex items-center gap-1.5 text-xs', className)}>
      <span className={cn('lp-dot', STATUS_TONE[status], busy(status) && 'animate-pulse')} />{STATUS_WORD[status]}
    </span>
  );
}

export function IconButton({ label, onClick, children, disabled, danger, active, className }: {
  label: string; onClick?: () => void; children: ReactNode; disabled?: boolean; danger?: boolean; active?: boolean; className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={onClick} disabled={disabled}
          className={cn('size-7 rounded-(--r-sm) [&_svg]:size-4', danger && 'hover:text-destructive', active && 'text-brand bg-brand-soft', className)}
        >{children}</Button>
      </TooltipTrigger>
      <TooltipContent className="text-xs">{label}</TooltipContent>
    </Tooltip>
  );
}

export function CopyIcon({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton label={done ? 'Copied' : label} onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }).catch(() => {})}>
      {done ? <Check className="text-(--ok)" /> : <Copy />}
    </IconButton>
  );
}

/** One line of connection info: label, value in mono, copy (and show/hide for secrets). */
export function InfoRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [shown, setShown] = useState(!secret);
  return (
    <div className="group/row flex h-7 items-center gap-2 text-xs">
      <span className="text-helper w-20 shrink-0">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-[12px]" title={shown ? value : undefined}>{shown ? value : '•'.repeat(Math.min(16, value.length))}</code>
      {secret && <IconButton label={shown ? 'Hide' : 'Show'} onClick={() => setShown(s => !s)}>{shown ? <EyeOff /> : <Eye />}</IconButton>}
      <CopyIcon text={value} label={`Copy ${label.toLowerCase()}`} />
    </div>
  );
}

export interface TabDef<T extends string> { id: T; label: string; icon?: ReactNode }
export function Tabs<T extends string>({ tabs, value, onChange, right }: { tabs: TabDef<T>[]; value: T; onChange: (t: T) => void; right?: ReactNode }) {
  return (
    <div className="bg-background flex h-10 shrink-0 items-end gap-0.5 border-b px-2" role="tablist">
      {tabs.map(t => (
        <button
          key={t.id} type="button" role="tab" aria-selected={value === t.id} onClick={() => onChange(t.id)}
          className={cn(
            'relative inline-flex h-9 items-center gap-1.5 px-3 text-(length:--fs-sm) transition-colors [&_svg]:size-4',
            value === t.id ? 'text-foreground font-semibold after:bg-brand after:absolute after:inset-x-2 after:bottom-0 after:h-0.5' : 'text-muted-foreground hover:text-foreground',
          )}
        >{t.icon}{t.label}</button>
      ))}
      <span className="flex-1" />
      {right && <div className="flex h-9 items-center gap-1">{right}</div>}
    </div>
  );
}

export function Modal({ title, description, onClose, children, footer, wide }: {
  title: string; description?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean;
}) {
  return (
    <Dialog open onOpenChange={o => { if (!o) onClose(); }}>
      <DialogContent className={cn('max-h-[88svh] gap-4 overflow-y-auto px-6 py-5', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')}>
        <DialogHeader className="gap-1">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className={description ? 'text-xs' : 'sr-only'}>{description ?? title}</DialogDescription>
        </DialogHeader>
        {children}
        {footer && <DialogFooter className="gap-2">{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}

/** Destructive confirmation: the person types the name of what goes away. */
export function ConfirmTyped({ title, message, word, action, onConfirm, onClose }: {
  title: string; message: string; word: string; action: string; onConfirm: () => Promise<unknown> | void; onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setPending(true); setError(null);
    try { await onConfirm(); onClose(); } catch (e) { setError((e as Error).message); } finally { setPending(false); }
  };
  return (
    <Modal title={title} description={message} onClose={onClose} footer={<>
      <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      <Button variant="destructive" size="sm" disabled={typed !== word || pending} onClick={go}>{action}</Button>
    </>}>
      <label className="grid gap-1.5 text-xs">
        <span className="text-muted-foreground">Type <code className="text-foreground font-mono font-semibold">{word}</code> to confirm</span>
        <Input autoFocus value={typed} onChange={e => setTyped(e.target.value)} className="bg-layer-2 h-9 font-mono text-[13px]" spellCheck={false} onKeyDown={e => { if (e.key === 'Enter' && typed === word) void go(); }} />
      </label>
      {error && <p className="text-destructive text-xs">{error}</p>}
    </Modal>
  );
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 p-6 text-center">
      {icon && <div className="text-helper [&_svg]:size-8">{icon}</div>}
      <p className="text-(length:--fs-md) font-semibold">{title}</p>
      {children && <div className="text-muted-foreground max-w-sm text-xs leading-relaxed">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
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
export function ResultGrid({ result, name = 'result' }: { result: Result; name?: string }) {
  if (!result.columns.length) {
    return (
      <div className="text-muted-foreground flex items-center gap-2 p-3 text-xs">
        <span className="lp-dot ok" />
        {result.affected !== null ? `${result.affected} row${result.affected === 1 ? '' : 's'} affected` : 'Done'} in {result.ms} ms
      </div>
    );
  }
  const exportAs = (kind: 'csv' | 'json') => {
    const text = kind === 'csv' ? toCsv(result.columns, result.rows) : JSON.stringify(result.rows.map(r => Object.fromEntries(result.columns.map((c, i) => [c, r[i]]))), null, 2);
    saveBlob(new Blob([text], { type: kind === 'csv' ? 'text/csv' : 'application/json' }), `${name}.${kind}`);
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="text-muted-foreground flex h-8 shrink-0 items-center gap-2 border-b px-3 text-xs">
        <span className="lp-dot ok" />
        <span className="tabular-nums">{result.rows.length} row{result.rows.length === 1 ? '' : 's'}{result.truncated ? ' (limit reached, more exist)' : ''} · {result.ms} ms</span>
        <span className="flex-1" />
        <Button variant="ghost" size="xs" onClick={() => exportAs('csv')}><Download />CSV</Button>
        <Button variant="ghost" size="xs" onClick={() => exportAs('json')}><Download />JSON</Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-max min-w-full border-collapse font-mono text-[12px]">
          <thead className="bg-layer sticky top-0 z-[1]">
            <tr>
              <th className="text-helper w-10 border-r border-b px-2 py-1.5 text-right font-normal">#</th>
              {result.columns.map((c, i) => <th key={i} className="border-r border-b px-2.5 py-1.5 text-left font-semibold whitespace-nowrap">{c}</th>)}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((r, ri) => (
              <tr key={ri} className="hover:bg-layer-hover/60">
                <td className="text-helper border-r border-b px-2 py-1 text-right tabular-nums">{ri + 1}</td>
                {r.map((v, ci) => (
                  <td key={ci} className={cn('max-w-[28rem] truncate border-r border-b px-2.5 py-1', RIGHT.has(result.types[ci]) && 'text-right tabular-nums', v === null && 'text-helper italic')} title={cellText(v)}>
                    {cellText(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function toCsv(names: string[], rows: unknown[][]) {
  const esc = (v: unknown) => { if (v === null || v === undefined) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [names.map(esc).join(','), ...rows.map(r => r.map(esc).join(','))].join('\n') + '\n';
}

/** Reads a picked file as text (imports). */
export function pickFile(accept: string): Promise<{ name: string; text: string } | null> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      if (f.size > 20 * 1024 * 1024) { resolve(null); throw new Error('Files up to 20 MB can be imported.'); }
      resolve({ name: f.name, text: await f.text() });
    };
    input.click();
  });
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="grid gap-1.5 text-xs">
      <span className="text-muted-foreground font-medium">{label}</span>
      {children}
      {hint && <span className="text-helper">{hint}</span>}
    </label>
  );
}

export const selectClass = 'border-border-strong bg-background hover:border-(--field-border) focus-visible:border-brand h-8 rounded-(--r-sm) border px-2 text-xs outline-none transition-colors';
export const inputClass = 'bg-background h-8 rounded-(--r-sm) px-2 text-xs';
