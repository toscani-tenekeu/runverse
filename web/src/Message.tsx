import { A } from '@solidjs/router';
import { For, Show } from 'solid-js';
import type { Language } from './api';
import { LangIcon } from './workbench/FileIcon';
import { Logo } from './workbench/chrome';

// Full-page messages of the app shell (loading, errors, unknown pages), shared by main.tsx and the start page.

export function Brand() {
  return <a class="brand" href="/"><Logo /><span>runverse</span></a>;
}

export function LanguageLinks(props: { languages: Language[] }) {
  return (
    <div class="lang-links">
      <For each={['language', 'framework'] as const}>{group => (
        <ul aria-label={group === 'language' ? 'Languages' : 'Frameworks'}>
          <For each={props.languages.filter(l => l.installed && l.group === group)}>{l => (
            <li><A href={`/editor/${l.id}`} class="lang-link"><LangIcon id={l.id} />{l.name}</A></li>
          )}</For>
        </ul>
      )}</For>
    </div>
  );
}

export function Message(props: { title: string; text?: string; languages?: Language[] }) {
  return (
    <div class="page-message">
      <div class="page-message-inner">
        <Brand />
        <h1>{props.title}</h1>
        <Show when={props.text}><p>{props.text}</p></Show>
        <Show when={props.languages}>{languages => (
          <>
            <p>Pick a language or a framework to start coding:</p>
            <LanguageLinks languages={languages()} />
          </>
        )}</Show>
      </div>
    </div>
  );
}
