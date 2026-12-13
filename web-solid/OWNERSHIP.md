# web-solid: ownership and conventions

`web-solid/` is the SolidJS rewrite of `web/` (React). The backend is unchanged: same HTTP routes, JSON, cookies and
WebSocket protocols. The look and the features stay; the implementation is pure Solid. `web/` stays as the reference
until the switch, and nobody edits it or `api/`.

## Rules (for every agent)

1. **Idiomatic Solid.** Signals, `createStore`/`produce`, `createMemo`, `createAsync` for data, and the control-flow
   components `<Show>`, `<For>`, `<Index>`, `<Switch>/<Match>`, `<Dynamic>`, `<Portal>`, `<ErrorBoundary>`,
   `<Suspense>`. Context only for state that is truly shared by a subtree. No React-isms: no `useState`/`useEffect`
   lookalikes, no `hooks/` folders or `useX` names for things that are not context readers, **no props destructuring**
   (read `props.x`, or use `splitProps`/`mergeProps`), no `className`/`asChild`/`forwardRef` patterns, no
   cva/clsx/tailwind-merge copies.
2. **No component-by-component ports of shadcn/Radix/sonner.** Use the app's own component set in
   `src/components/ui` (below). Kobalte is allowed only where accessibility needs it (dialog, menu, select, popover);
   prefer native elements otherwise (`<input type="checkbox" role="switch" class="switch">`, `<select class="field">`,
   `<details>`…).
3. **Data and state:** `@solidjs/router` (`query`, `createAsync`, `action`, `revalidate`, `useNavigate`, `useParams`,
   `<A>`) and Solid stores. No TanStack Query.
4. **Wire compatibility** with the API: same routes, JSON, cookies, WebSocket messages. The API client modules
   (`src/api.ts`, `src/project/api.ts`, `src/db/api.ts`, `src/account/account.ts`, `src/limits/client.ts`) have the same
   exports as in `web/`; extend them, do not fork them.
5. **Lean.** No dependency that ~30 lines of Solid can replace. Ask before adding any dependency.

## Who owns what

Phase 1 (foundation) created every file below. Placeholders say `OWNER: … Placeholder from Phase 1` at the top:
replace their bodies, **keep their exported names and props** (other owners import them). Files only one area uses
go next to that area's other files. Anything shared that you need from another owner: import it, do not copy it.

| Owner | Files |
| --- | --- |
| foundation | `package.json`, `vite.config.ts`, `tsconfig.json`, `index.html`, `public/`, `vendor/`, `scripts/vendor.ts`, `src/main.tsx`, `src/index.css`, `src/shell.css`, `src/components/ui/*`, `src/lib/*`, `src/theme.ts`, `src/prefs.ts`, `src/storage.ts`, `src/links.ts`, `src/modes.ts`, `src/version.d.ts`, `src/vue-compiler.d.ts`, `src/Message.tsx`, `src/Placeholder.tsx`, `src/Dialog.tsx`, `src/preview.ts`, `src/bundler.ts`, `src/import.ts`, `src/export.ts`, all API clients (`src/api.ts`, `src/project/api.ts`, `src/db/api.ts`, `src/account/account.ts`, `src/limits/client.ts`), `src/workbench/*` (FileIcon, chrome, files, Tree, LanguagePicker, PanelAction, keys, mobile, workbench.css), `src/limits/WaitingRoom.tsx`, `src/account/AccountBadge.tsx` |
| snippets | `src/Workspace.tsx`, `src/CodeEditor.tsx` (ported by foundation; also used by projects and databases, keep its props), `src/EditorTabs.tsx` (+ `Breadcrumbs`, used by projects), `src/Explorer.tsx`, `src/Terminal.tsx`, `src/WebPreview.tsx`, `src/ServerPreview.tsx`, `src/CommandPalette.tsx`, and new files only these use |
| projects | `src/project/*` except `api.ts` (`ProjectWorkspace`, `MyProjects`, `NewProject` exist as placeholders; add `ProjectExplorer`, `ProjectDialogs`, `PtyTerminal`…) |
| databases | `src/db/*` except `api.ts` (`DatabasePanel` exists as a placeholder; `db/env.ts` is copied from web) |
| account | `src/Login.tsx`, `src/Settings.tsx` (`SettingsDialog`, `SHORTCUTS`, `ShareDialog`, `ImportDialog`, `ImportReportDialog`, `ImportKind`), `src/StartPage.tsx`, `src/account/*` UI, `src/limits/*` UI other than `WaitingRoom` |

Foundation-owned files may be changed by others only to fix a bug or to add something genuinely shared; say so in the
commit message.

## Routes (`src/main.tsx`)

The root layout `AuthGate` checks `authQuery`: the first check shows "Loading…", then the sign-in page when sign-in
is enabled and there is no session; a 401 anywhere (`rv-unauthorized` event) revalidates it. An `ErrorBoundary`
around the pages shows "Runverse can't reach its server." for uncaught data errors.

| Path | Component | Owner |
| --- | --- | --- |
| `/editor` | `StartPage` (renders `MyProjects`, `NewProject`; `#projects` scrolls to them) | account (+ projects) |
| `/editor/:lang` | `EditorPage` → `Workspace` keyed by language id, draft from `takePendingWorkspace` or `rv-draft-<id>`, else the starter | snippets |
| `/s/:id` | `SnippetPage` → `ProjectWorkspace` for `kind: 'workspace'`, else `Workspace` (`persist={false}`, `expiresAt`) | snippets / projects |
| `*404` | "This page doesn't exist." | foundation |

`<Toaster />` is mounted once next to the router. In production nginx serves these paths with `/app/index.html`; the
dev server does the same (`vite.config.ts`), so `bun run dev` and open `http://localhost:5173/editor`.

## Component set (`import { … } from '@/components/ui'`)

Plain Solid components with semantic classes; all styles in `src/components/ui/ui.css`, all values from the tokens
in `src/index.css`.

- `Button` (`variant`: primary | danger | outline | secondary | ghost | link; `size`: md | lg | sm | xs | icon |
  icon-sm | icon-xs; `type` defaults to "button") and `buttonClass(variant, size, extra)` for links (`<A class=…>`).
- `Tooltip content side` wraps exactly one element; no wrapper element, no provider.
- `Modal title description onClose footer class closeButton autoFocus open` (render it inside `<Show>`; `open`
  defaults to true) and `Drawer open onOpenChange side title` (Kobalte dialog).
- `Menu`/`MenuTrigger`/`MenuContent`/`MenuItem` (`onSelect danger shortcut keepOpen disabled`)/`MenuCheckItem`/
  `MenuLabel`/`MenuGroup`/`MenuSeparator`/`MenuSub label`, and `ContextMenu`/`ContextMenuTrigger`/
  `ContextMenuContent` taking the same items (Kobalte).
- `Popover`/`PopoverTrigger`/`PopoverAnchor`/`PopoverContent flush autoFocus` (Kobalte).
- `toast(msg, { duration })`, `toast.success`, `toast.error`, `toast.warning`, `toast.info`, `<Toaster/>` (a store).
- `CopyButton text label`.
- `CommandList items placeholder empty compact autofocus` over `CommandEntry { id, label, keywords, group, separator,
  disabled, content, onSelect }`: search + arrow keys + Enter (palette, pickers).
- `PanelGroup orientation storageKey defaultLayout onLayoutChange ref`, `Panel id minSize maxSize defaultSize
  collapsible collapsedSize onResize ref`, `ResizeHandle class disabled`. Sizes: number = px, `"40%"` = percent;
  layouts are `{ panelId: percent }`. Handles: `PanelHandle { collapse, expand, isCollapsed, resize, getSize }`,
  `PanelGroupHandle { getLayout, setLayout }`. Layouts persist in localStorage under `rv-layout:<storageKey>`.
- CSS-only: `class="field"` (+ `field-sm`) on inputs/textarea/select, `field-label`, `kbd`, `switch` on
  `<input type="checkbox" role="switch">`, helpers `.muted .helper .danger-text .truncate .spin .sr-only`,
  `.lp-dot`/`.lp-label` status dots.

Shared app pieces: `Message`/`Brand`/`LanguageLinks` (`src/Message.tsx`), `createDialog()` → `{ prompt, confirm, view }`
(`src/Dialog.tsx`, render `{dialog.view}` once), `workbench/chrome.tsx` (`Logo`, `TitleAction`, `LayoutToggles`,
`ActivityButton`, `GitHubLink`, `StatusButton`), `workbench/files.ts` (`FileTab`, `allFolders`, `parent`, `base`,
`draftKey`, `starter`), `workbench/Tree.tsx` (`TreeRow`, `TreeAction`), `LanguagePicker`, `PanelAction`, `FileIcon`/
`FolderIcon`/`LangIcon`, `WaitingBanner`/`waitForSlot`/`formatEta`, `AccountBadge`, `preview.ts` (`injectBridge`,
`inlineAssets`, `buildDocument`, `LogLine`), `lib/format.ts` (`formatDate`).

## Conventions

- **Props:** `props.x` in JSX and effects; `splitProps(props, [...])` to forward the rest; `mergeProps` for defaults.
  Accept `class` (not `className`).
- **Imperative handles:** a child takes `ref?: HandleRef<T>` and calls `exposeHandle(props.ref, { … })` once; the
  parent writes `let term!: PtyTerminalHandle; <PtyTerminal ref={term} />` (`src/lib/utils.ts`).
- **Data:** wrap reads in `query(fn, 'key')` next to the client (see `languagesQuery`, `snippetQuery`, `authQuery`,
  `accountQuery`), read them with `createAsync(() => xQuery(arg))`, refresh with `revalidate(xQuery.key)`. Writes:
  plain async functions or `action()`; then `revalidate` what changed. Show errors with `<ErrorBoundary>` or
  `toast.error(e.message)`.
- **Global state** lives in module-level signals created once: `isDark`/`setTheme`/`toggleTheme` (`theme.ts`),
  `editorPrefs`/`setPrefs` (`prefs.ts`), `sharedLinks` (`links.ts`), `isMobile` (`workbench/mobile.ts`). Use
  `load`/`save` from `storage.ts` for localStorage.
- **Styling:** plain CSS, one file per screen or area next to its components (e.g. `src/project/project.css`, imported
  by the component that needs it), semantic class names (`.explorer-row`, `.is-active`), every colour/size/radius from
  the tokens in `index.css` (`--bg`, `--layer`, `--layer-hover`, `--border`, `--text`, `--text-muted`, `--brand`,
  `--brand-soft`, `--bad`, `--ok`, `--warn`, `--fs-*`, `--r-*`, `--fast`, `--ease`, `--mono`…). No Tailwind, no
  inline style objects except for computed values. Overlays fade; nothing zooms or slides.
- **Icons:** `lucide-solid` (`XxxIcon` names); they get `.lucide` (stroke 1.6). Size them in CSS.
- **Routing:** `<A href>` for links, `useNavigate()` to navigate, `useParams()` for `:lang`/`:id`.
- **Build:** `bun run build` (vendor payloads + `tsc -b` + `vite build`) must pass before every commit.
  React, Vue, Svelte, Preact, Alpine and `@tailwindcss/browser` are payloads of the in-browser starters
  (`vendor/*.ts` → `public/vendor/*.js` via `scripts/vendor.ts`, used by `bundler.ts`), not app dependencies.
