// OWNER: snippets. Placeholder from Phase 1; keep the props. Build it on <Modal> + <CommandList>.
import type { JSX } from 'solid-js';
import type { FileTab } from './workbench/files';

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

export function CommandPalette(_props: CommandPaletteProps) {
  return null;
}
