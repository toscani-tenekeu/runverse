// OWNER: account. Placeholder from Phase 1; keep the exports (used by both workspaces and project screens).
import { Modal } from '@/components/ui';
import { mod } from './workbench/keys';

export const SHORTCUTS: [string, string][] = [
  [`${mod}+Enter`, 'Run'],
  [`${mod}+P`, 'Go to file or run a command'],
  [`${mod}+B`, 'Show or hide the file explorer'],
  [`${mod}+\\`, 'Show or hide the output panel'],
  ['Ctrl+`', 'Show or hide the terminal'],
  [`${mod}+.`, 'Focus mode (code only)'],
  [`${mod}+,`, 'Settings'],
];

export function SettingsDialog(props: { onClose: () => void; onError: (message: string) => void }) {
  return <Modal title="Settings" description="Not ported yet (owner: account)." onClose={props.onClose} />;
}

export function ShareDialog(props: { id: string; expiresAt: number; onClose: () => void }) {
  return <Modal title="Share" description="Not ported yet (owner: account)." onClose={props.onClose} />;
}

export type ImportKind = 'files' | 'folder' | 'workspace';

export function ImportDialog(props: { onChoose: (kind: ImportKind) => void; onClose: () => void }) {
  return <Modal title="Import" description="Not ported yet (owner: account)." onClose={props.onClose} />;
}

export type ImportReport = { added: number; replaced: number; skipped: { name: string; reason: string }[] };

export function ImportReportDialog(props: { report: ImportReport; onClose: () => void }) {
  return <Modal title="Imported" description="Not ported yet (owner: account)." onClose={props.onClose} />;
}
