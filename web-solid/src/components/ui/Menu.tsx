/*
 * Dropdown and context menus. Thin wrappers over Kobalte (focus, typeahead, keyboard and submenus are what a
 * menu needs for accessibility); every part gets the app's classes so screens only compose them:
 *
 *   <Menu>
 *     <MenuTrigger class={buttonClass('ghost', 'icon-sm')}><EllipsisIcon /></MenuTrigger>
 *     <MenuContent>
 *       <MenuItem onSelect={rename}><PencilIcon />Rename</MenuItem>
 *       <MenuSeparator />
 *       <MenuItem danger onSelect={remove}><TrashIcon />Delete</MenuItem>
 *     </MenuContent>
 *   </Menu>
 *
 * The same items work inside <ContextMenu><ContextMenuTrigger>…</ContextMenuTrigger><ContextMenuContent>…</…>.
 */
import { ContextMenu as KContextMenu } from '@kobalte/core/context-menu';
import { DropdownMenu } from '@kobalte/core/dropdown-menu';
import { CheckIcon, ChevronRightIcon } from 'lucide-solid';
import { Show, splitProps, type ComponentProps, type JSX } from 'solid-js';
import { cx } from '@/lib/utils';

export type MenuProps = ComponentProps<typeof DropdownMenu>;
/** Root of a dropdown menu. Accepts Kobalte's root props (open, onOpenChange, placement, gutter, modal…). */
export function Menu(props: MenuProps) {
  return <DropdownMenu gutter={4} placement="bottom-start" {...props} />;
}
export const MenuTrigger = DropdownMenu.Trigger;

export function MenuContent(props: { class?: string; children?: JSX.Element; onCloseAutoFocus?: (e: Event) => void }) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content class={cx('menu', props.class)} onCloseAutoFocus={props.onCloseAutoFocus}>
        {props.children}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  );
}

export type ContextMenuProps = ComponentProps<typeof KContextMenu>;
export function ContextMenu(props: ContextMenuProps) {
  return <KContextMenu {...props} />;
}
export const ContextMenuTrigger = KContextMenu.Trigger;
export function ContextMenuContent(props: { class?: string; children?: JSX.Element }) {
  return (
    <KContextMenu.Portal>
      <KContextMenu.Content class={cx('menu', props.class)}>{props.children}</KContextMenu.Content>
    </KContextMenu.Portal>
  );
}

// Kobalte's dropdown and context menus share their item parts, so these work in both.
type ItemProps = {
  onSelect?: () => void;
  disabled?: boolean;
  /** Red, for destructive actions. */
  danger?: boolean;
  /** Keyboard hint shown on the right, e.g. "⌘S". */
  shortcut?: string;
  /** Keep the menu open after selecting. */
  keepOpen?: boolean;
  class?: string;
  children?: JSX.Element;
};

export function MenuItem(props: ItemProps) {
  const [local, rest] = splitProps(props, ['danger', 'shortcut', 'class', 'children', 'keepOpen']);
  return (
    <DropdownMenu.Item class={cx('menu-item', local.danger && 'is-danger', local.class)} closeOnSelect={!local.keepOpen} {...rest}>
      {local.children}
      <Show when={local.shortcut}><span class="menu-shortcut">{local.shortcut}</span></Show>
    </DropdownMenu.Item>
  );
}

export function MenuCheckItem(props: Omit<ItemProps, 'danger'> & { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <DropdownMenu.CheckboxItem
      class={cx('menu-item has-check', props.class)}
      checked={props.checked}
      onChange={props.onChange}
      disabled={props.disabled}
      closeOnSelect={!props.keepOpen}
    >
      <DropdownMenu.ItemIndicator class="menu-check"><CheckIcon /></DropdownMenu.ItemIndicator>
      {props.children}
      <Show when={props.shortcut}><span class="menu-shortcut">{props.shortcut}</span></Show>
    </DropdownMenu.CheckboxItem>
  );
}

export function MenuLabel(props: { children: JSX.Element }) {
  return <DropdownMenu.GroupLabel class="menu-label">{props.children}</DropdownMenu.GroupLabel>;
}
export const MenuGroup = DropdownMenu.Group;

export function MenuSeparator() {
  return <DropdownMenu.Separator class="menu-separator" />;
}

/** A nested menu: <MenuSub label={<><Icon/>Export</>}>…items…</MenuSub> */
export function MenuSub(props: { label: JSX.Element; disabled?: boolean; children: JSX.Element }) {
  return (
    <DropdownMenu.Sub overlap gutter={4}>
      <DropdownMenu.SubTrigger class="menu-item" disabled={props.disabled}>
        {props.label}
        <ChevronRightIcon class="menu-chevron" />
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.SubContent class="menu">{props.children}</DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  );
}
