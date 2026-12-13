// OWNER: databases. Placeholder from Phase 1 (opened from the project workspace); keep the props.
import { Placeholder } from '../Placeholder';

export interface DatabasePanelProps {
  workspaceId: string;
  /** The workspace's framework (laravel, django…): adds its shortcuts. */
  framework?: string;
  onClose: () => void;
  /** Put the .env snippet into the workspace's .env (else the API writes /workspace/.env). */
  onInsertEnv?: (snippet: string) => void;
  /** Run a command in the workspace terminal (Laravel shortcuts). */
  onRunInTerminal?: (command: string) => void;
}

export function DatabasePanel(_props: DatabasePanelProps) {
  return <Placeholder name="DatabasePanel" owner="databases" />;
}
