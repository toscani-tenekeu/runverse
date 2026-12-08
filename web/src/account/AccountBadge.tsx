import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Fuel } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ACCOUNT_URL, accountQuery, syncAccountProjects } from './account';

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

/** Title bar: the plan and the Compute Fuel left, linking to the account page (hosted plans only). */
export function AccountBadge({ className }: { className?: string }) {
  const { data: a } = useQuery(accountQuery);
  useEffect(() => { if (a?.signedIn) void syncAccountProjects(); }, [a?.signedIn]);
  if (!a?.enabled) return null;
  const empty = a.fuel.total <= 0;
  const title = a.signedIn
    ? `${a.plan.name}: ${fmt(a.fuel.total)} Compute Fuel left${a.renewDue ? '. Your plan is due for renewal' : ''}. Open your account`
    : `Anonymous demo: ${fmt(a.fuel.total)} of ${fmt(a.fuel.period)} Compute Fuel left today. Sign in with KmerHosting for Runverse 1: 50 per day, free`;
  return (
    <a
      href={ACCOUNT_URL} title={title}
      className={cn('hover:bg-layer-hover inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors',
        empty ? 'text-destructive' : 'text-muted-foreground', className)}
    >
      <Fuel className="size-3.5" />
      <span className="hidden lg:inline">{a.signedIn ? a.plan.name : 'Demo'}</span>
      <span>{a.signedIn ? `${fmt(a.fuel.total)} fuel` : `${fmt(a.fuel.total)}/${fmt(a.fuel.period)} fuel`}</span>
      {a.renewDue && <span className="text-foreground font-medium">Renew</span>}
      {!a.signedIn && <span className="text-foreground hidden font-medium sm:inline">Sign in</span>}
    </a>
  );
}
