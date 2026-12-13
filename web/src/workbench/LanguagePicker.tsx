import { createMemo, createSignal, Show } from 'solid-js';
import { CheckIcon, ChevronsUpDownIcon, FolderPlusIcon } from 'lucide-solid';
import type { Language } from '@/api';
import { CommandList, Popover, PopoverContent, PopoverTrigger, type CommandEntry } from '@/components/ui';
import { LangIcon } from './FileIcon';

// A searchable list of languages and frameworks; picking one opens its editor.
// In a project, `current` is the project's template and "New project" leads to the start page's project list.
export function LanguagePicker(props: {
  current: Pick<Language, 'id' | 'name'> & Partial<Pick<Language, 'version'>>;
  languages: Language[];
  onPick: (id: string) => void;
  onNewProject?: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  const items = createMemo(() => {
    const list: CommandEntry[] = (['language', 'framework'] as const).flatMap(group =>
      props.languages.filter(l => l.group === group).map(l => ({
        id: l.id,
        label: l.name,
        keywords: l.id,
        group: group === 'language' ? 'Languages' : 'Frameworks',
        disabled: !l.installed,
        content: () => (
          <>
            <CheckIcon class="lang-check" style={{ opacity: l.id === props.current.id ? 1 : 0 }} />
            <LangIcon id={l.id} /><span class="truncate">{l.name}</span>
            <span class="lang-version">{l.installed ? l.version ?? '' : 'not installed'}</span>
          </>
        ),
        onSelect: () => { setOpen(false); if (l.id !== props.current.id) props.onPick(l.id); },
      })),
    );
    const newProject = props.onNewProject;
    if (newProject) list.push({
      id: 'new-project', label: 'New project…', keywords: 'new project', separator: true,
      content: () => <><FolderPlusIcon /><span>New project…</span></>,
      onSelect: () => { setOpen(false); newProject(); },
    });
    return list;
  });

  return (
    <Popover open={open()} onOpenChange={setOpen} placement="bottom-start">
      <PopoverTrigger class="lang-picker" aria-label="Language or framework">
        <LangIcon id={props.current.id} /><span class="truncate lang-picker-name">{props.current.name}</span>
        <Show when={props.current.version}><span class="lang-picker-version">{props.current.version}</span></Show>
        <ChevronsUpDownIcon class="lang-picker-chevron" />
      </PopoverTrigger>
      <PopoverContent flush class="lang-picker-menu">
        <CommandList compact items={items()} empty="No match." listStyle={{ 'max-height': '320px' }} />
      </PopoverContent>
    </Popover>
  );
}
