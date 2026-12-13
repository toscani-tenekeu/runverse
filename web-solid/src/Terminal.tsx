// OWNER: snippets. Placeholder from Phase 1; keep the props.
import type { CodeFile } from './api';
import { Placeholder } from './Placeholder';

export interface TerminalProps {
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  files: CodeFile[];
  folders: string[];
  available: boolean; // Bash, or the backend framework, is installed on the server
  /** A backend framework's commands (php artisan, python manage.py…) run in its own package. */
  framework?: { id: string; hint: string };
  /** Changes when a run starts or finishes, so the terminal can take the keyboard back if it was in use. */
  runTick?: number;
}

export function Terminal(_props: TerminalProps) {
  return <Placeholder name="Terminal" owner="snippets" />;
}
