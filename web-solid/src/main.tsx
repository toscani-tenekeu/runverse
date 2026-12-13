import { createAsync, query, revalidate, Route, Router, useParams, type RouteSectionProps } from '@solidjs/router';
import { createMemo, ErrorBoundary, Match, onCleanup, Show, Switch } from 'solid-js';
import { render } from 'solid-js/web';
import { authQuery, getSnippet, languagesQuery, type Code, type Language } from './api';
import { syncAccountProjects } from './account/account';
import { Toaster } from './components/ui';
import { takePendingWorkspace } from './import';
import { Login } from './Login';
import { Message } from './Message';
import { ProjectWorkspace } from './project/ProjectWorkspace';
import { StartPage } from './StartPage';
import { load } from './storage';
import { draftKey, starter } from './workbench/files';
import { Workspace } from './Workspace';
import './index.css';
import './components/ui/ui.css';
import './workbench/workbench.css';
import './shell.css';
import './limits/client'; // browser id on API requests, interaction tracking

// With sign-in on, nothing but the sign-in page is shown until there is a session.
function AuthGate(props: RouteSectionProps) {
  // A failed check counts as "no gate": the pages show their own "can't reach its server" message.
  const auth = createAsync(() => authQuery().catch(() => null));
  const again = () => void revalidate(authQuery.key);
  addEventListener('rv-unauthorized', again);
  onCleanup(() => removeEventListener('rv-unauthorized', again));
  // Only the first check shows "Loading…": a later revalidation keeps the last answer on screen.
  return (
    <Show when={auth() !== undefined} fallback={<Message title="Loading…" />}>
      <Show when={!(auth()?.authEnabled && !auth()?.authenticated)} fallback={<Login />}>
        <ErrorBoundary fallback={e => <Message title="Runverse can't reach its server." text={String(e?.message ?? e)} />}>
          {props.children}
        </ErrorBoundary>
      </Show>
    </Show>
  );
}

const draftFor = (l: Language): Code => {
  const draft = takePendingWorkspace(l.id) ?? load<Code>(draftKey(l.id));
  return draft?.files?.length ? draft : starter(l);
};

// /editor/:lang — a fresh workspace per language (keyed by id, so revalidating the list keeps it).
function EditorPage() {
  const params = useParams<{ lang: string }>();
  const languages = createAsync(() => languagesQuery());
  return (
    <ErrorBoundary fallback={e => <Message title="Runverse can't reach its server." text={String(e?.message ?? e)} />}>
      <Show when={languages()} fallback={<Message title="Loading…" />}>{list => {
        const lang = createMemo(() => list().find(x => x.id === params.lang));
        return (
          <Switch>
            <Match when={!lang()}><Message title={`“${params.lang}” isn't a language Runverse knows.`} languages={list()} /></Match>
            <Match when={!lang()!.installed}><Message title={`${lang()!.name} isn't installed on this server yet.`} languages={list()} /></Match>
            <Match when={lang()?.id} keyed>{_id => <Workspace lang={lang()!} initial={draftFor(lang()!)} persist />}</Match>
          </Switch>
        );
      }}</Show>
    </ErrorBoundary>
  );
}

// A signed-in account's projects open from any browser: their owner keys are fetched first.
const openSnippet = query(async (id: string) => {
  await syncAccountProjects();
  return getSnippet(id);
}, 'open-snippet');

// /s/:id — a shared snippet or a project workspace.
function SnippetPage() {
  const params = useParams<{ id: string }>();
  const page = createAsync(async () => {
    const id = params.id;
    const [langs, snippet] = await Promise.allSettled([languagesQuery(), openSnippet(id)]);
    return { id, langs, snippet };
  });
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const languages = () => { const l = page()?.langs; return l?.status === 'fulfilled' ? l.value : undefined; };
  const snippet = () => { const s = page()?.snippet; return s?.status === 'fulfilled' ? s.value : undefined; };
  const lang = () => languages()?.find(l => l.id === snippet()?.language);
  return (
    <Show when={page()?.id} keyed fallback={<Message title="Loading…" />}>{id => (
      <Switch>
        <Match when={page()!.snippet.status === 'rejected'}>
          <Message title="This link doesn't work." text={message((page()!.snippet as PromiseRejectedResult).reason)} languages={languages()} />
        </Match>
        <Match when={snippet()?.kind === 'workspace'}><ProjectWorkspace id={id} /></Match>
        <Match when={page()!.langs.status === 'rejected'}>
          <Message title="Runverse can't reach its server." text={message((page()!.langs as PromiseRejectedResult).reason)} />
        </Match>
        <Match when={!lang()}><Message title="This snippet uses a language this server doesn't have." languages={languages()} /></Match>
        <Match when={snippet()}>{s => <Workspace lang={lang()!} initial={s()} persist={false} expiresAt={s().expiresAt} />}</Match>
      </Switch>
    )}</Show>
  );
}

const NotFound = () => <Message title="This page doesn't exist." />;

render(
  () => (
    <>
      <Router root={AuthGate}>
        <Route path="/editor" component={StartPage} />
        <Route path="/editor/:lang" component={EditorPage} />
        <Route path="/s/:id" component={SnippetPage} />
        <Route path="*404" component={NotFound} />
      </Router>
      <Toaster />
    </>
  ),
  document.getElementById('root')!,
);
