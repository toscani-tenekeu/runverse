// OWNER: snippets. Placeholder from Phase 1 (also used by project/ProjectWorkspace); keep the props.
import type { FileTab } from './workbench/files';
import { Placeholder } from './Placeholder';

export interface EditorTabsProps {
  files: FileTab[]; // every file, to know the entry file and to tell same-named tabs apart
  openKeys: string[];
  activeKey: string;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onNew: () => void;
}

export function EditorTabs(_props: EditorTabsProps) {
  return <Placeholder name="EditorTabs" owner="snippets" />;
}

export function Breadcrumbs(props: { path: string }) {
  return <span class="muted">{props.path}</span>;
}
