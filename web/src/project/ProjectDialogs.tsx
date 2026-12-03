import { useState, type FormEvent } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { linkUrl, rememberLink, updateLink } from '../links';
import { CopyButton, Modal, formatDate } from '../Settings';
import { claimWorkspace, extendWorkspace, saveDev, type DevInfo } from './api';

const DAY = 86_400_000;

/** "6 days left", "5 hours left", "Expires in 20 minutes". */
export function timeLeft(expiresAt: number, now = Date.now()) {
  const ms = expiresAt - now;
  if (ms <= 0) return 'Expired';
  const days = Math.round(ms / DAY);
  if (ms >= DAY) return `${days} day${days === 1 ? '' : 's'} left`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'} left`;
  const mins = Math.max(1, Math.floor(ms / 60_000));
  return `Expires in ${mins} minute${mins === 1 ? '' : 's'}`;
}

/** "just now", "3 hours ago", "2 days ago". */
export function ago(at: number | undefined, now = Date.now()) {
  if (!at) return 'Never';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'Just now';
  const units: [number, string][] = [[86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  for (const [n, name] of units) if (s >= n) { const v = Math.floor(s / n); return `${v} ${name}${v === 1 ? '' : 's'} ago`; }
  return 'Just now';
}

const CHOICES = [{ days: 1, label: '1 more day' }, { days: 7, label: '7 more days' }, { days: 30, label: 'As long as possible' }];

/** Extend a project before it expires: a few more days, never past `maxDays` from today. */
export function ExtendDialog({ id, expiresAt, maxDays, onClose, onExtended }: {
  id: string; expiresAt: number; maxDays: number; onClose: () => void; onExtended: (expiresAt: number) => void;
}) {
  const now = Date.now();
  const cap = now + maxDays * DAY;
  const options = CHOICES.map(c => ({ ...c, until: Math.min(Math.max(expiresAt, now) + c.days * DAY, cap) }))
    .filter((c, i, all) => all.findIndex(x => x.until === c.until) === i);
  const [pick, setPick] = useState(() => options.find(o => o.until > expiresAt + 60_000)?.days ?? 0);
  const [busy, setBusy] = useState(false);
  const atMax = expiresAt >= cap - 60 * 60_000;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pick || busy) return;
    setBusy(true);
    try {
      const r = await extendWorkspace(id, pick);
      updateLink(id, { expiresAt: r.expiresAt });
      onExtended(r.expiresAt);
      toast(`Kept until ${formatDate(r.expiresAt)}`);
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not extend it.');
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Keep this project longer" onClose={onClose}
      description={`The link works until ${formatDate(expiresAt)} (${timeLeft(expiresAt).toLowerCase()}). A project can be kept at most ${maxDays} days from today.`}
      footer={<>
        <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" type="submit" form="rv-extend" disabled={!pick || busy || atMax}>{busy && <Loader2 className="animate-spin" />}Extend</Button>
      </>}
    >
      {atMax ? (
        <p className="text-muted-foreground text-sm">This project already lives as long as it can. Try again in a few days.</p>
      ) : (
        <form id="rv-extend" onSubmit={submit} className="grid gap-1.5" role="radiogroup" aria-label="How much longer">
          {options.map(o => {
            const gain = o.until > expiresAt + 60_000;
            return (
              <label
                key={o.days}
                className={cn('flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-[13px] transition-colors',
                  pick === o.days ? 'border-brand bg-brand-soft' : 'hover:bg-layer-hover', !gain && 'pointer-events-none opacity-50')}
              >
                <input type="radio" name="days" className="accent-(--brand)" checked={pick === o.days} disabled={!gain} onChange={() => setPick(o.days)} />
                <span className="flex-1 font-medium">{o.label}</span>
                <span className="text-muted-foreground text-xs">until {formatDate(o.until)}</span>
              </label>
            );
          })}
        </form>
      )}
    </Modal>
  );
}

export const recoveryText = (id: string, key: string, name: string) => [
  `Runverse project recovery key`,
  ``,
  `Project:      ${name}`,
  `Link:         ${linkUrl(id)}`,
  `Recovery key: ${key}`,
  ``,
  `To use this project from another browser, open ${location.origin}/editor,`,
  `choose "Import a project" and paste the link and the recovery key.`,
  `Anyone with both can edit and delete the project: keep this file private.`,
  ``,
].join('\n');

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The owner's recovery key: the link plus this key restore ownership in another browser. */
export function RecoveryKeyDialog({ id, token, name, onClose }: { id: string; token: string; name: string; onClose: () => void }) {
  const close = () => { updateLink(id, { keyShown: true }); onClose(); };
  return (
    <Modal
      title="Save your recovery key" onClose={close}
      description="This browser is the only one that can edit this project. With the link and this key you can get it back in another browser, or after clearing this one."
      footer={<Button size="sm" onClick={close}>I saved it</Button>}
    >
      <div className="grid gap-3">
        <div className="grid gap-1">
          <span className="lp-label">Link</span>
          <code className="bg-layer truncate rounded-md border px-2.5 py-1.5 font-mono text-xs">{linkUrl(id)}</code>
        </div>
        <div className="grid gap-1">
          <span className="lp-label">Recovery key</span>
          <code className="bg-layer rounded-md border px-2.5 py-1.5 font-mono text-xs break-all select-all" data-testid="recovery-key">{token}</code>
        </div>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={token} label="Copy key" />
          <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={() => download(`runverse-${id}-recovery-key.txt`, recoveryText(id, token, name))}>
            <Download />Download as text
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">Anyone with the link and the key can edit and delete the project. Keep the key private; Runverse can't show it to anyone else.</p>
      </div>
    </Modal>
  );
}

/** The project id in a pasted link (https://…/s/ab12cd34), or the id itself. */
export const idFromLink = (s: string) => /(?:^|\/s\/)([a-z0-9]{8})\/?(?:[?#].*)?$/i.exec(s.trim())?.[1]?.toLowerCase() ?? null;

/** "Import a project": link + recovery key -> this browser becomes an owner too. */
export function ImportProjectDialog({ onClose, onImported }: { onClose: () => void; onImported?: (id: string) => void }) {
  const [link, setLink] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const id = idFromLink(link);
    if (!id) { setError('Paste the project link, like ' + linkUrl('ab12cd34') + '.'); return; }
    const k = key.trim().replace(/^Recovery key:\s*/i, '');
    if (!/^[A-Za-z0-9_-]{24,64}$/.test(k)) { setError('That does not look like a recovery key.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await claimWorkspace(id, k);
      rememberLink({ id, language: r.template.name, expiresAt: r.expiresAt, token: k, workspace: true, keyShown: true });
      toast(`${r.template.name} project imported.`);
      onImported?.(id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not import it.');
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Import a project" onClose={onClose}
      description="Paste a project's link and its recovery key to edit it from this browser."
      footer={<>
        <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" type="submit" form="rv-import-project" disabled={busy}>{busy && <Loader2 className="animate-spin" />}Import</Button>
      </>}
    >
      <form id="rv-import-project" onSubmit={submit} className="grid gap-3">
        <label className="grid gap-1">
          <span className="lp-label">Project link</span>
          <Input value={link} onChange={e => setLink(e.target.value)} placeholder={linkUrl('ab12cd34')} autoFocus spellCheck={false} className="font-mono text-xs" />
        </label>
        <label className="grid gap-1">
          <span className="lp-label">Recovery key</span>
          <Input value={key} onChange={e => setKey(e.target.value)} spellCheck={false} autoComplete="off" className="font-mono text-xs" />
        </label>
        {error && <p className="text-destructive flex items-center gap-1.5 text-xs" role="alert"><span className="lp-dot bad" />{error}</p>}
      </form>
    </Modal>
  );
}

/** Dev server settings: "Start on open" and the command it runs. */
export function DevServerDialog({ id, dev, onClose, onSaved }: { id: string; dev: DevInfo; onClose: () => void; onSaved: (s: { autostart: boolean; command: string }) => void }) {
  const [autostart, setAutostart] = useState(dev.autostart);
  const [command, setCommand] = useState(dev.command);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try { onSaved(await saveDev(id, { autostart, command })); onClose(); } catch (err) { toast(err instanceof Error ? err.message : 'Could not save.'); setBusy(false); }
  };
  return (
    <Modal
      title="Dev server" onClose={onClose}
      description="The dev server runs in the background: it keeps running when you close its terminal tab, until you stop it or the workspace sleeps."
      footer={<>
        <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
        <Button size="sm" type="submit" form="rv-dev-settings" disabled={busy || (autostart && !command.trim())}>Save</Button>
      </>}
    >
      <form id="rv-dev-settings" onSubmit={submit} className="grid gap-4">
        <label className="grid gap-1">
          <span className="lp-label">Command</span>
          <Input value={command} onChange={e => setCommand(e.target.value)} spellCheck={false} className="font-mono text-xs" placeholder={dev.defaultCommand} />
          {command.trim() !== dev.defaultCommand && dev.defaultCommand && (
            <button type="button" className="text-link hover:text-brand-hover justify-self-start text-xs" onClick={() => setCommand(dev.defaultCommand)}>Use the default: <code className="font-mono">{dev.defaultCommand}</code></button>
          )}
        </label>
        <div className="flex items-start justify-between gap-4">
          <label htmlFor="rv-dev-autostart" className="grid gap-0.5 text-[13px]">
            <span className="font-medium">Start on open</span>
            <span className="text-muted-foreground text-xs">Runs the command whenever the workspace starts, also after it slept.</span>
          </label>
          <Switch id="rv-dev-autostart" checked={autostart} onCheckedChange={setAutostart} />
        </div>
      </form>
    </Modal>
  );
}
