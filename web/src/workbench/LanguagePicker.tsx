import { useState } from 'react';
import { Check, ChevronsUpDown, FolderPlus } from 'lucide-react';
import type { Language } from '@/api';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { LangIcon } from './FileIcon';
import { cn } from '@/lib/utils';

// A searchable list of languages and frameworks; picking one opens its editor.
// In a project, `current` is the project's template and "New project" leads to the start page's project list.
export function LanguagePicker({ current, languages, onPick, onNewProject }: {
  current: Pick<Language, 'id' | 'name'> & Partial<Pick<Language, 'version'>>; languages: Language[]; onPick: (id: string) => void; onNewProject?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button" aria-label="Language or framework"
          className="hover:bg-layer-hover inline-flex h-8 max-w-56 items-center gap-1.5 rounded-md border border-transparent px-2.5 text-(length:--fs-sm) transition-colors hover:border-border"
        >
          <LangIcon id={current.id} /><span className="truncate font-medium">{current.name}</span>
          {current.version && <span className="text-muted-foreground hidden sm:inline">{current.version}</span>}
          <ChevronsUpDown className="text-muted-foreground size-3 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-0">
        <Command className="[&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-item]]:h-7 [&_[cmdk-item]]:py-0 [&_[cmdk-item]]:text-[13px]">
          <CommandInput placeholder="Search…" className="h-10 text-[13px]" />
          <CommandList className="max-h-80">
            <CommandEmpty className="py-4 text-center text-xs">No match.</CommandEmpty>
            {(['language', 'framework'] as const).map(group => (
              <CommandGroup key={group} heading={group === 'language' ? 'Languages' : 'Frameworks'}>
                {languages.filter(l => l.group === group).map(l => (
                  <CommandItem
                    key={l.id} value={`${l.name} ${l.id}`} disabled={!l.installed}
                    onSelect={() => { setOpen(false); if (l.id !== current.id) onPick(l.id); }}
                  >
                    <Check className={cn('text-brand size-3.5', l.id === current.id ? 'opacity-100' : 'opacity-0')} />
                    <LangIcon id={l.id} className="size-3.5" /><span className="truncate">{l.name}</span>
                    <span className="text-helper ml-auto text-xs">{l.installed ? l.version ?? '' : 'not installed'}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
            {onNewProject && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem value="new project" onSelect={() => { setOpen(false); onNewProject(); }}>
                    <FolderPlus className="size-3.5" /><span>New project…</span>
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
