// OWNER: snippets. Placeholder from Phase 1; keep the props. The pure document helpers are in ./preview.ts.
import type { LogLine } from './preview';
import { Placeholder } from './Placeholder';

export interface WebPreviewProps {
  doc: string;
  version: number; // bump to reload the frame even when the document is unchanged
  onLog: (line: LogLine) => void;
}

export function WebPreview(_props: WebPreviewProps) {
  return <Placeholder name="WebPreview" owner="snippets" />;
}
