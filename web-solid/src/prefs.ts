import { createRoot, createSignal } from 'solid-js';
import { load, save } from './storage';

// Editor preferences, shared by the editor and the settings dialog and remembered between visits.
export interface EditorPrefs { fontSize: number; wrap: boolean }

const KEY = 'rv-prefs';
export const FONT_MIN = 11;
export const FONT_MAX = 24;
const DEFAULTS: EditorPrefs = { fontSize: 14, wrap: false };

const clampSize = (n: number) => Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(n)));

const [current, setCurrent] = createRoot(() => createSignal<EditorPrefs>((() => {
  const stored = load<Partial<EditorPrefs>>(KEY);
  return { fontSize: clampSize(stored?.fontSize ?? DEFAULTS.fontSize), wrap: stored?.wrap ?? DEFAULTS.wrap };
})()));

/** The current preferences, a signal: `editorPrefs().fontSize`. */
export const editorPrefs = current;

export function setPrefs(change: Partial<EditorPrefs>) {
  const next = { ...current(), ...change, fontSize: clampSize(change.fontSize ?? current().fontSize) };
  save(KEY, next);
  setCurrent(next);
}
