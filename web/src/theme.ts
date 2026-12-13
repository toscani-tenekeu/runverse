import { createRoot, createSignal } from 'solid-js';
import { save } from './storage';

// Same storage key as the landing page, so the choice carries over between them.
const KEY = 'rv-theme';

// One theme for the whole app; index.html sets data-theme before first paint.
const [dark, setDark] = createRoot(() => {
  const t = document.documentElement.dataset.theme;
  return createSignal(t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
});

/** `isDark()` is true in the dark theme. */
export const isDark = dark;

export function setTheme(next: 'light' | 'dark') {
  document.documentElement.dataset.theme = next;
  save(KEY, next);
  setDark(next === 'dark');
}

export const toggleTheme = () => setTheme(dark() ? 'light' : 'dark');
