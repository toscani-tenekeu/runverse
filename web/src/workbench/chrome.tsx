// Pieces of the editor chrome shared by the snippet workspace, the project workspace and the login page.
import { For, Show, type JSX } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  PanelBottomDashedIcon, PanelBottomIcon, PanelLeftDashedIcon, PanelLeftIcon, PanelRightDashedIcon, PanelRightIcon,
} from 'lucide-solid';
import { siGithub } from 'simple-icons';
import { Tooltip } from '@/components/ui';
import { cx } from '@/lib/utils';

export function Logo(props: { class?: string }) {
  return (
    <svg class={cx('logo', props.class)} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M23.8 8.2A11 11 0 1 0 23.8 23.8" fill="none" stroke="currentColor" stroke-width="4.2" stroke-linecap="round" />
      <path d="M13.2 11.2 21 16l-7.8 4.8z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
      <circle cx="27.5" cy="16" r="3.2" fill="var(--brand)" />
    </svg>
  );
}

/** A round icon button in the title bar. */
export function TitleAction(props: { label: string; onClick: () => void; children: JSX.Element }) {
  return (
    <Tooltip content={props.label} side="bottom">
      <button type="button" class="title-action" aria-label={props.label} onClick={() => props.onClick()}>{props.children}</button>
    </Tooltip>
  );
}

const LAYOUT_ICONS = {
  left: [PanelLeftIcon, PanelLeftDashedIcon],
  bottom: [PanelBottomIcon, PanelBottomDashedIcon],
  right: [PanelRightIcon, PanelRightDashedIcon],
} as const;

export type LayoutToggle = { label: string; open: boolean; onToggle: () => void; icon: 'left' | 'bottom' | 'right' };

/** VS Code-style panel toggles: the icon is filled while its panel is open. */
export function LayoutToggles(props: { items: LayoutToggle[] }) {
  return (
    <div class="layout-toggles" role="group" aria-label="Layout">
      <For each={props.items}>{it => (
        <Tooltip content={it.label} side="bottom">
          <button
            type="button" class="layout-toggle" aria-label={it.label} aria-pressed={it.open}
            onClick={() => it.onToggle()}
          ><Dynamic component={LAYOUT_ICONS[it.icon][it.open ? 0 : 1]} /></button>
        </Tooltip>
      )}</For>
    </div>
  );
}

/** One button of the activity bar on the far left. */
export function ActivityButton(props: { label: string; active?: boolean; onClick: () => void; children: JSX.Element }) {
  return (
    <Tooltip content={props.label} side="right">
      <button
        type="button" class="activity-button" aria-label={props.label}
        aria-current={props.active ? 'page' : undefined} onClick={() => props.onClick()}
      >{props.children}</button>
    </Tooltip>
  );
}

export function GitHubLink() {
  return (
    <a
      href="https://github.com/toscani-tenekeu/runverse" target="_blank" rel="noopener noreferrer"
      aria-label="Source code on GitHub" title="Source code on GitHub" class="status-button"
    >
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={siGithub.path} /></svg>
    </a>
  );
}

/** A button in the status bar; the label hides on narrow screens. */
export function StatusButton(props: { label: string; onClick: () => void; active?: boolean; disabled?: boolean; children: JSX.Element }) {
  return (
    <button
      type="button" onClick={() => props.onClick()} disabled={props.disabled} aria-pressed={props.active}
      aria-label={props.label} title={props.label} class="status-button"
    >{props.children}<Show when={props.label}><span class="status-label">{props.label}</span></Show></button>
  );
}
