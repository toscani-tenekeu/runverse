import { A, createAsync, useLocation, useNavigate } from '@solidjs/router';
import { createEffect, createMemo, For, on, Show, type JSX } from 'solid-js';
import { ChevronDownIcon, CodeXmlIcon, FolderGit2Icon, LayoutTemplateIcon } from 'lucide-solid';
import { languagesQuery, type Language } from './api';
import { Brand, Message } from './Message';
import { MyProjects } from './project/MyProjects';
import { NewProject } from './project/NewProject';
import { templatesQuery } from './project/queries';
import { LangIcon } from './workbench/FileIcon';
import './account/start.css';

const KIND_LABEL = { browser: 'Runs in your browser', server: 'Runs on the server' } as const;

type BlockId = 'languages' | 'frameworks' | 'projects';

/** One of the choices on the start page. Its id is also the URL hash that opens it (/editor#projects). */
interface Block {
  id: BlockId;
  title: string;
  text: string;
  hint: string;
  icon: () => JSX.Element;
  count: string;
  preview: string[];
}

const detail = (l: Language) =>
  [l.base, l.version].filter(Boolean).join(' ') || (l.kind ? KIND_LABEL[l.kind] : 'In your browser');

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** /editor: choose what to start. Three blocks first (Languages, Frameworks, Projects); clicking one shows its items. */
export function StartPage() {
  // A failed load throws into the ErrorBoundary of the root layout ("Runverse can't reach its server.").
  const languages = createAsync(() => languagesQuery());
  return (
    <Show when={languages()} fallback={<Message title="Loading…" />}>{list => <Start languages={list()} />}</Show>
  );
}

function Start(props: { languages: Language[] }) {
  const location = useLocation();
  const navigate = useNavigate();
  // Projects off, or the server can't say: the Projects block is simply not shown.
  const projects = createAsync(() => templatesQuery().catch(() => null));
  const templates = () => {
    const d = projects();
    return d?.enabled && d.templates.length ? d : undefined;
  };

  const inGroup = (group: Language['group']) => props.languages.filter(l => l.group === group);

  // Built once, so the blocks keep their buttons (and focus) when the project templates arrive.
  const langs = inGroup('language');
  const frameworks = inGroup('framework');
  const base: Block[] = [
    {
      id: 'languages', title: 'Languages', icon: () => <CodeXmlIcon />,
      text: 'One file of code that you run to see its output.',
      hint: 'For learning, exercises and quick tests.',
      count: plural(langs.length, 'language', 'languages'), preview: langs.slice(0, 5).map(l => l.id),
    },
    {
      id: 'frameworks', title: 'Frameworks', icon: () => <LayoutTemplateIcon />,
      text: 'A small starter to try a framework, with a live preview.',
      hint: 'For trying React, Vue, Laravel… in a few files.',
      count: plural(frameworks.length, 'framework', 'frameworks'), preview: frameworks.slice(0, 5).map(l => l.id),
    },
  ].filter(b => b.preview.length) as Block[];
  const projectBlock = createMemo((): Block | undefined => {
    const t = templates();
    return t && {
      id: 'projects', title: 'Projects', icon: () => <FolderGit2Icon />,
      text: 'A real app with a terminal, packages and a live dev server.',
      hint: 'For building a real Laravel, React or Django app.',
      count: plural(t.templates.length, 'template', 'templates'), preview: t.templates.slice(0, 5).map(x => x.id),
    };
  });
  const blocks = createMemo(() => {
    const p = projectBlock();
    return p ? [...base, p] : base;
  });

  // The open block lives in the URL hash, so a link can open it and Back closes it.
  const open = () => {
    const id = location.hash.replace(/^#/, '');
    return blocks().some(b => b.id === id) ? (id as BlockId) : null;
  };
  const toggle = (id: BlockId) => navigate(open() === id ? '/editor' : `/editor#${id}`, { scroll: false });

  // Bring the open block's items into view when they are off screen (phones, or /editor#projects from the landing page).
  createEffect(on(open, id => {
    if (id) requestAnimationFrame(() => document.getElementById(`start-panel-${id}`)?.scrollIntoView({ block: 'nearest' }));
  }));

  return (
    <div class="start">
      <div class="start-inner">
        <Brand />
        <h1>What do you want to build?</h1>
        <MyProjects />
        <section class="start-choose" aria-labelledby="start-choose-title">
          <h2 id="start-choose-title" class="start-group-title">Start something new</h2>
          {/* Each block is followed by its items, so Tab goes from a block straight into what it opened. On wide
              screens the CSS puts the blocks side by side and the open items in a full-width row under them. */}
          <div class="start-blocks" style={{ '--blocks': blocks().length }}>
            <For each={blocks()}>{block => (
              <>
                <button
                  type="button" id={`start-block-${block.id}`}
                  class="start-block" classList={{ 'is-open': open() === block.id }}
                  aria-expanded={open() === block.id} aria-controls={`start-panel-${block.id}`}
                  onClick={() => toggle(block.id)}
                >
                  <span class="start-block-icon">{block.icon()}</span>
                  <span class="start-block-title">{block.title}</span>
                  <span class="start-block-text">{block.text}</span>
                  <span class="start-block-hint">{block.hint}</span>
                  <span class="start-block-foot">
                    <span class="start-block-preview" aria-hidden="true">
                      <For each={block.preview}>{id => <LangIcon id={id} />}</For>
                    </span>
                    <span class="start-block-count">{block.count}</span>
                    <ChevronDownIcon class="start-block-chevron" />
                  </span>
                </button>
                <Show when={open() === block.id}>
                  <div
                    id={`start-panel-${block.id}`} class="start-panel" role="region"
                    aria-labelledby={`start-block-${block.id}`}
                  >
                    <Show
                      when={block.id === 'projects' && templates()}
                      fallback={
                        <>
                          <Show when={block.id === 'frameworks' && templates()}>
                            <p class="start-panel-note">
                              These starters are for trying a framework. To build a real app with a terminal and
                              packages, <A href="/editor#projects" noScroll>start a project</A> instead.
                            </p>
                          </Show>
                          <LanguageGrid languages={inGroup(block.id === 'languages' ? 'language' : 'framework')} />
                        </>
                      }
                    >{t => <NewProject templates={t().templates} idleMinutes={t().idleMinutes} />}</Show>
                  </div>
                </Show>
              </>
            )}</For>
          </div>
        </section>
      </div>
    </div>
  );
}

function LanguageGrid(props: { languages: Language[] }) {
  return (
    <ul class="start-grid">
      <For each={props.languages}>{l => (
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
  );
}
