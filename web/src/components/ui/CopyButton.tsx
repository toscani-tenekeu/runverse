import { CheckIcon, CopyIcon } from 'lucide-solid';
import { createSignal, Show } from 'solid-js';
import { Button } from './Button';

/** "Copy" that turns into "Copied" for a moment. */
export function CopyButton(props: { text: string; label?: string }) {
  const [copied, setCopied] = createSignal(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* clipboard blocked */ }
  };
  return (
    <Button variant="outline" size="xs" onClick={copy}>
      <Show when={copied()} fallback={<><CopyIcon />{props.label ?? 'Copy'}</>}><CheckIcon />Copied</Show>
    </Button>
  );
}
