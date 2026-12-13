import { splitProps, type JSX } from 'solid-js';
import { cx } from '@/lib/utils';

export type ButtonVariant = 'primary' | 'danger' | 'outline' | 'secondary' | 'ghost' | 'link';
export type ButtonSize = 'md' | 'lg' | 'sm' | 'xs' | 'icon' | 'icon-sm' | 'icon-xs';

/** Classes for anything that should look like a button (e.g. an `<A>` or `<a>`). */
export function buttonClass(variant: ButtonVariant = 'primary', size: ButtonSize = 'md', extra?: string) {
  return cx('btn', `btn-${variant}`, size !== 'md' && `btn-${size}`, extra);
}

export type ButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

/** A native <button> with the app's look. `type` defaults to "button". */
export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, ['variant', 'size', 'class', 'type']);
  return <button type={local.type ?? 'button'} class={buttonClass(local.variant, local.size, local.class)} {...rest} />;
}
