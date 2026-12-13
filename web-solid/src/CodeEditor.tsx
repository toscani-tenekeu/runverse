import { createEffect, on, onCleanup, onMount } from 'solid-js';
import { EditorState, Compartment, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { loadMode } from './modes';

// Colours come from CSS variables, so the editor follows the light/dark theme without rebuilding.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword], color: 'var(--syn-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--syn-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--syn-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: 'var(--syn-function)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--syn-type)' },
  { tag: [t.definition(t.variableName), t.propertyName], color: 'var(--ed-ink)' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--syn-meta)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--ed-bg)', color: 'var(--ed-ink)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.65' },
  '.cm-content': { caretColor: 'var(--brand)', padding: '6px 0' },
  '.cm-cursor': { borderLeftColor: 'var(--brand)', borderLeftWidth: '2px' },
  '.cm-gutters': { backgroundColor: 'var(--ed-bg)', color: 'var(--ed-muted)', border: 'none', paddingLeft: '4px' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 12px 0 8px', minWidth: '36px' },
  '.cm-activeLine': { backgroundColor: 'var(--ed-active)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--ed-ink)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'rgba(242,182,48,.25) !important' },
  '&.cm-focused': { outline: 'none' },
  '.cm-matchingBracket': { backgroundColor: 'rgba(242,182,48,.2)', outline: '1px solid rgba(242,182,48,.5)' },
  '.cm-placeholder': { color: 'var(--ed-muted)' },
});

export interface CodeEditorProps {
  fileKey: string; // a stable id per file, so each file keeps its own undo history
  value: string;
  mode: string;
  onChange: (value: string) => void;
  onRun: () => void;
  fontSize: number;
  wrap: boolean;
  onCursor?: (pos: { line: number; col: number }) => void;
}

type Props = CodeEditorProps;
const sizeTheme = (px: number) => EditorView.theme({ '&': { fontSize: `${px}px` } });

/** CodeMirror 6 for one file at a time; each `fileKey` keeps its own undo history. */
export function CodeEditor(props: Props) {
  let host!: HTMLDivElement;
  let view: EditorView | undefined;
  const states = new Map<string, EditorState>();
  const language = new Compartment();
  const sizeC = new Compartment();
  const wrapC = new Compartment();
  let modeExt: Extension = [];

  const prefExtensions = () => [sizeC.of(sizeTheme(props.fontSize)), wrapC.of(props.wrap ? EditorView.lineWrapping : [])];
  const reconfigurePrefs = (v: EditorView) => v.dispatch({
    effects: [sizeC.reconfigure(sizeTheme(props.fontSize)), wrapC.reconfigure(props.wrap ? EditorView.lineWrapping : [])],
  });
  const reportCursor = (state: EditorState) => {
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    props.onCursor?.({ line: line.number, col: head - line.from + 1 });
  };
  // Put the caret in the code right away on a computer; on a phone that would pop the keyboard up.
  const focusEditor = () => { if (matchMedia('(pointer: fine)').matches) view?.focus(); };

  const makeState = (doc: string) => EditorState.create({
    doc,
    extensions: [
      lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(),
      history(), bracketMatching(), indentOnInput(),
      keymap.of([
        { key: 'Mod-Enter', preventDefault: true, run: () => (props.onRun(), true) },
        indentWithTab, ...defaultKeymap, ...historyKeymap,
      ]),
      syntaxHighlighting(highlight), theme, ...prefExtensions(),
      language.of(modeExt),
      EditorView.updateListener.of(u => {
        if (u.docChanged) props.onChange(u.state.doc.toString());
        if (u.selectionSet || u.docChanged) reportCursor(u.state);
      }),
    ],
  });

  onMount(() => {
    view = new EditorView({ parent: host, state: makeState(props.value) });
    states.set(props.fileKey, view.state);
    reportCursor(view.state);
    focusEditor();
    onCleanup(() => view?.destroy());
  });

  // Switch files: stash the current state, restore (or create) the next one. Same file: take outside changes
  // (reset, shared snippet loaded).
  createEffect(on(() => [props.fileKey, props.value] as const, ([key, value], prev) => {
    const v = view;
    if (!v) return;
    const shown = prev?.[0] ?? key;
    if (shown !== key) {
      states.set(shown, v.state);
      const next = states.get(key);
      v.setState(next && next.doc.toString() === value ? next : makeState(value));
      v.dispatch({ effects: language.reconfigure(modeExt) });
      reconfigurePrefs(v);
      reportCursor(v.state);
      focusEditor();
    } else if (v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, { defer: true }));

  createEffect(on(() => [props.fontSize, props.wrap], () => { if (view) reconfigurePrefs(view); }, { defer: true }));

  createEffect(() => {
    const mode = props.mode;
    let alive = true;
    void loadMode(mode).then(ext => {
      if (!alive) return;
      modeExt = ext;
      view?.dispatch({ effects: language.reconfigure(ext) });
    });
    onCleanup(() => { alive = false; });
  });

  return <div class="cm-host" ref={host} />;
}
