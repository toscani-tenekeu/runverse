import { createAsync, revalidate } from '@solidjs/router';
import { createEffect, onCleanup, Show } from 'solid-js';
import { FuelIcon } from 'lucide-solid';
import { cx } from '@/lib/utils';
import { ACCOUNT_URL, accountQuery, syncAccountProjects } from './account';

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

/** Title bar: the plan and the Compute Fuel left, linking to the account page (hosted plans only). */
export function AccountBadge(props: { class?: string }) {
  const account = createAsync(() => accountQuery());
  const timer = setInterval(() => void revalidate(accountQuery.key), 60_000);
  onCleanup(() => clearInterval(timer));
  createEffect(() => { if (account()?.signedIn) void syncAccountProjects(); });
  return (
    <Show when={account()?.enabled ? account() : undefined}>{a => {
      const title = () => a().signedIn
        ? `${a().plan.name}: ${fmt(a().fuel.total)} Compute Fuel left${a().renewDue ? '. Your plan is due for renewal' : ''}. Open your account`
        : `Anonymous demo: ${fmt(a().fuel.total)} of ${fmt(a().fuel.period)} Compute Fuel left today. Sign in with KmerHosting for Runverse 1: 50 per day, free`;
      return (
        <a href={ACCOUNT_URL} rel="external" title={title()} class={cx('account-badge', a().fuel.total <= 0 && 'is-empty', props.class)}>
          <FuelIcon />
          <span class="account-plan">{a().signedIn ? a().plan.name : 'Demo'}</span>
          <span>{a().signedIn ? `${fmt(a().fuel.total)} fuel` : `${fmt(a().fuel.total)}/${fmt(a().fuel.period)} fuel`}</span>
          <Show when={a().renewDue}><strong>Renew</strong></Show>
          <Show when={!a().signedIn}><strong class="account-signin">Sign in</strong></Show>
        </a>
      );
    }}</Show>
  );
}
