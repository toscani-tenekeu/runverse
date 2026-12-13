import { Show } from 'solid-js';
import { LoaderCircleIcon } from 'lucide-solid';
import { Button } from '@/components/ui';
import { getQueuePlace, type QueuePlace } from '../project/api';

// The waiting room: every workspace slot is taken, so this project waits in line and starts by itself.

const POLL_MS = 3000;

/**
 * Polls the place in line (which also keeps it) until the workspace runs. Resolves true when it runs,
 * false when the place was lost (left the line, or the server forgot it). `signal` stops waiting.
 */
export async function waitForSlot(id: string, onPlace: (p: QueuePlace) => void, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    await new Promise(r => setTimeout(r, POLL_MS));
    if (signal.aborted) return false;
    const r = await getQueuePlace(id).catch(() => null);
    if (!r) continue; // a network blip: keep trying (the place lasts 45 s without a poll)
    if (r.running) return true;
    if (!r.queued) return false;
    onPlace({ position: r.position ?? 1, waiting: r.waiting ?? 1, etaSeconds: r.etaSeconds ?? 60 });
  }
  return false;
}

export const formatEta = (s: number) =>
  s < 60 ? 'less than a minute' : s < 90 ? 'about a minute' : `about ${Math.round(s / 60)} minutes`;

export function WaitingBanner(props: { place: QueuePlace; onLeave: () => void }) {
  return (
    <div class="waiting-banner" role="status" aria-live="polite">
      <LoaderCircleIcon class="spin waiting-spinner" />
      <span class="waiting-text">
        Every workspace slot is taken right now.{' '}
        <Show when={props.place.position > 1} fallback="You are next in line">
          <>You are number <strong>{props.place.position}</strong> in line</>
        </Show>
        {' '}({formatEta(props.place.etaSeconds)}). Your project starts by itself; keep this tab open.
      </span>
      <Button size="sm" variant="outline" onClick={() => props.onLeave()}>Leave the line</Button>
    </div>
  );
}
