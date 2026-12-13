// File-list helpers shared by the snippet workspace, its explorer and the project explorer.
import type { Code, Language } from '@/api';

export interface FileTab { key: string; name: string; content: string }

export const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Every folder that exists: the empty ones the user made plus every parent of a file. */
export function allFolders(files: FileTab[], folders: string[]) {
  const set = new Set(folders);
  for (const f of files) for (let p = parent(f.name); p; p = parent(p)) set.add(p);
  for (const f of [...set]) for (let p = parent(f); p; p = parent(p)) set.add(p);
  return [...set].sort();
}

/** localStorage key of the unsaved snippet for a language. */
export const draftKey = (id: string) => `rv-draft-${id}`;

/** The starter files of a language. */
export const starter = (l: Language): Code => ({ language: l.id, files: l.files ?? [{ name: l.file, content: l.template }], stdin: '' });
