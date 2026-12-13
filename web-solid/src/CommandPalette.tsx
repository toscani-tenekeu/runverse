// Ctrl+P: type a few letters of a file to open it, or the name of a command to run it.
import { createMemo, Show, type JSX } from 'solid-js';
import { CommandList, Modal, type CommandEntry } from '@/components/ui';
import { base, parent, type FileTab } from './workbench/files';
import { FileIcon } from './workbench/FileIcon';
import './workspace.css';

export interface PaletteCommand {
  id: string;
  label: string;
  icon: JSX.Element;
  shortcut?: string;
  run: () => void;
}

export interface CommandPaletteProps {
  files: FileTab[];
  activeKey: string;
  commands: PaletteCommand[];
  onPick: (key: string) => void;
  onClose: () => void;
}

// Files and commands are matched on their visible text; letters in order are enough, a substring ranks higher.
const score = (entry: CommandEntry, q: string) => {
  const v = (entry.keywords ?? entry.label).toLowerCase();
  if (v.includes(q)) return 1;
  let at = 0;
  for (const ch of q) { at = v.indexOf(ch, at); if (at < 0) return 0; at++; }
  return 0.5;
};

export function CommandPalette(props: CommandPaletteProps) {
  const done = (fn: () => void) => { props.onClose(); fn(); };

  const items = createMemo<CommandEntry[]>(() => [
    ...props.files.map(f => ({
      id: `file-${f.key}`,
      label: base(f.name),
      keywords: `file ${f.name}`,
      group: 'Files',
      onSelect: () => done(() => props.onPick(f.key)),
      content: () => (
        <>
          <FileIcon name={f.name} />
          <span class="truncate">{base(f.name)}</span>
          <span class="palette-folder truncate">{parent(f.name)}</span>
          <Show when={f.key === props.activeKey}><span class="palette-open"><span class="lp-dot ok" />open</span></Show>
        </>
      ),
    })),
    ...props.commands.map(c => ({
      id: `command-${c.id}`,
      label: c.label,
      keywords: `command ${c.label}`,
      group: 'Commands',
      onSelect: () => done(c.run),
      content: () => (
        <>
          <span class="palette-icon">{c.icon}</span>
          <span class="truncate">{c.label}</span>
          <Show when={c.shortcut}><span class="palette-shortcut">{c.shortcut}</span></Show>
        </>
      ),
    })),
  ]);

  return (
    <Modal
      title="Go to file or run a command" description="Type a file name or a command."
      onClose={() => props.onClose()} closeButton={false} class="palette"
    >
      <CommandList items={items()} match={score} placeholder="Go to file or run a command…" empty="Nothing matches." />
    </Modal>
  );
}
