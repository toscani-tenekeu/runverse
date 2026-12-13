import { createRoot, createSignal } from 'solid-js';

/** Phones get a stacked layout instead of side-by-side panels. A signal shared by the whole app: `isMobile()`. */
export const isMobile = createRoot(() => {
  const m = matchMedia('(max-width: 767px)');
  const [matches, setMatches] = createSignal(m.matches);
  m.addEventListener('change', () => setMatches(m.matches));
  return matches;
});
