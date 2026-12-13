// OWNER: snippets. Placeholder from Phase 1; replace the body, keep the props.
import type { Code, Language } from './api';
import { Placeholder } from './Placeholder';

export interface WorkspaceProps {
  lang: Language;
  initial: Code;
  /** Drafts are kept for /editor/<lang>; a shared snippet stays untouched until it is edited. */
  persist: boolean;
  expiresAt?: number;
}

export function Workspace(props: WorkspaceProps) {
  return <div style={{ height: '100svh' }}><Placeholder name={`Workspace: ${props.lang.name}`} owner="snippets" /></div>;
}
