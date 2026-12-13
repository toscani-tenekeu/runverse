// OWNER: account. Placeholder from Phase 1: /editor, choose what to start (languages, frameworks, projects).
import { createAsync } from '@solidjs/router';
import { onMount, Show } from 'solid-js';
import { languagesQuery } from './api';
import { Message } from './Message';
import { MyProjects } from './project/MyProjects';
import { NewProject } from './project/NewProject';

export function StartPage() {
  const languages = createAsync(() => languagesQuery());
  onMount(() => {
    if (location.hash === '#projects')
      requestAnimationFrame(() => document.getElementById('projects')?.scrollIntoView({ block: 'start' }));
  });
  return (
    <Show when={languages()} fallback={<Message title="Loading…" />}>{list => (
      <>
        <Message title="What do you want to build?" languages={list()} />
        <MyProjects />
        <div id="projects"><NewProject /></div>
      </>
    )}</Show>
  );
}
