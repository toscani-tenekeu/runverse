// OWNER: snippets. Placeholder from Phase 1; keep the props. Shared tree pieces live in workbench/Tree.tsx and
// workbench/files.ts (FileTab, allFolders).
import type { FileTab } from './workbench/files';
import { Placeholder } from './Placeholder';

export interface ExplorerProps {
  title: string; // the workspace, shown like VS Code's folder name
  files: FileTab[];
  folders: string[];
  activeKey: string;
  collapsed: Set<string>;
  onOpen: (key: string) => void;
  onToggle: (folder: string) => void;
  onCollapseAll: () => void;
  onNewFile: (folder: string) => void;
  onNewFolder: (folder: string) => void;
  onRenameFile: (file: FileTab) => void;
  onRenameFolder: (folder: string) => void;
  onDeleteFile: (file: FileTab) => void;
  onDeleteFolder: (folder: string) => void;
  onSetEntry: (file: FileTab) => void;
}

export function Explorer(_props: ExplorerProps) {
  return <Placeholder name="Explorer" owner="snippets" />;
}
