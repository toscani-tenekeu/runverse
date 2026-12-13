// The preview frame of web pages and frontend frameworks. The pure document helpers are in ./preview.ts.
import { onCleanup, onMount, Show } from 'solid-js';
import type { LogLine } from './preview';
import './workspace.css';

export { buildDocument, injectBridge, inlineAssets, resolve, type LogLine } from './preview';

export interface WebPreviewProps {
  doc: string;
  version: number; // bump to reload the frame even when the document is unchanged
  onLog: (line: LogLine) => void;
}

export function WebPreview(props: WebPreviewProps) {
  let frame: HTMLIFrameElement | undefined;

  onMount(() => {
    const listen = (e: MessageEvent) => {
      if (e.source !== frame?.contentWindow || !e.data?.__runverse) return;
      props.onLog({ level: e.data.level, text: String(e.data.text) });
    };
    addEventListener('message', listen);
    onCleanup(() => removeEventListener('message', listen));
  });

  // A new version is a new frame, so the page starts over even when the document is the same.
  return (
    <Show when={String(props.version)} keyed>
      {_version => (
        <iframe
          ref={frame}
          class="preview-frame"
          title="Preview"
          // No allow-same-origin: the page can't reach Runverse's cookies or storage.
          sandbox="allow-scripts allow-modals allow-forms allow-popups"
          srcdoc={props.doc}
        />
      )}
    </Show>
  );
}
