// OWNER: snippets. Placeholder from Phase 1; keep the exports.
import type { Code } from './api';
import type { LogLine } from './preview';
import type { HandleRef } from '@/lib/utils';
import { Placeholder } from './Placeholder';

export interface ServerPreviewHandle {
  /** Sends the address bar's request again (the Run button). */
  reload: () => void;
}

export function appPath(href: string, current: string) {
  try {
    const url = new URL(href, `http://localhost${current}`);
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1' && url.hostname !== 'testserver') return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

export interface ServerPreviewProps {
  code: Code;
  onLog: (line: LogLine) => void;
  ref?: HandleRef<ServerPreviewHandle>;
}

export function ServerPreview(_props: ServerPreviewProps) {
  return <Placeholder name="ServerPreview" owner="snippets" />;
}
