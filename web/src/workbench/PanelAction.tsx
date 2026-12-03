import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/** A small icon button for panel headers (terminal, output, preview). */
export function PanelAction({ label, onClick, children, disabled, pressed, className, keepFocus }: {
  label: string; onClick: () => void; children: ReactNode; disabled?: boolean; pressed?: boolean; className?: string;
  keepFocus?: boolean; // the terminal leaves focus alone after this button (it hides the panel)
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button" aria-label={label} onClick={onClick} disabled={disabled} aria-pressed={pressed} data-keep-focus={keepFocus || undefined}
          className={cn(
            'text-muted-foreground hover:text-foreground hover:bg-layer-hover aria-pressed:bg-brand-soft aria-pressed:text-brand inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-[background-color,color] duration-(--fast) focus-visible:outline-2 focus-visible:outline-(--focus) disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4',
            className,
          )}
        >{children}</button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="text-xs">{label}</TooltipContent>
    </Tooltip>
  );
}
