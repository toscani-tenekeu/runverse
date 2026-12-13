import { A, createAsync } from '@solidjs/router';
import { For, onMount, Show } from 'solid-js';
import { languagesQuery, type Language } from './api';
import { Brand, Message } from './Message';
import { MyProjects } from './project/MyProjects';
import { NewProject } from './project/NewProject';
import { LangIcon } from './workbench/FileIcon';
import './account/start.css';

const KIND_LABEL = { browser: 'Runs in your browser', server: 'Runs on the server' } as const;

const GROUPS = [
  { id: 'language', title: 'Languages', text: 'A program with its input and output.' },
  { id: 'framework', title: 'Frameworks', text: 'A starter project with a live preview.' },
] as const;

const detail = (l: Language) =>
  [l.base, l.version].filter(Boolean).join(' ') || (l.kind ? KIND_LABEL[l.kind] : 'In your browser');

/** /editor: choose what to start, languages and frameworks side by side, then the projects. */
export function StartPage() {
  // A failed load throws into the ErrorBoundary of the root layout ("Runverse can't reach its server.").
  const languages = createAsync(() => languagesQuery());
  return (
    <Show when={languages()} fallback={<Message title="Loading…" />}>{list => <Start languages={list()} />}</Show>
  );
}

function Start(props: { languages: Language[] }) {
  // /editor#projects (from the landing page) lands on the projects once the page is there.
  onMount(() => {
    if (location.hash === '#projects')
      requestAnimationFrame(() => document.getElementById('projects')?.scrollIntoView({ block: 'start' }));
  });
  return (
    <div class="start">
      <div class="start-inner">
        <Brand />
        <h1>What do you want to build?</h1>
        <MyProjects />
        <For each={GROUPS}>{group => (
          <section class="start-group" aria-labelledby={`start-${group.id}`}>
            <h2 id={`start-${group.id}`}>
              <span class="start-group-title">{group.title}</span>
              <span class="start-group-text">{group.text}</span>
            </h2>
            <ul class="start-grid">
              <For each={props.languages.filter(l => l.group === group.id)}>{l => (
                <li>
                  <Show
                    when={l.installed}
                    fallback={
                      <span class="start-card is-missing" title="Not installed on this server">
                        <LangIcon id={l.id} />
                        <strong>{l.name}</strong>
                        <span>Not installed</span>
                      </span>
                    }
                  >
                    <A href={`/editor/${l.id}`} class="start-card">
                      <LangIcon id={l.id} />
                      <strong>{l.name}</strong>
                      <span class="truncate">{detail(l)}</span>
                    </A>
                  </Show>
                </li>
              )}</For>
            </ul>
          </section>
        )}</For>
        <div id="projects" class="start-projects">
          <NewProject />
        </div>
      </div>
    </div>
  );
}
