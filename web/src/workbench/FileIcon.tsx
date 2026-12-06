import { cn } from '@/lib/utils';

// VS Code-style icons (Material Icon Theme, MIT) served as static SVGs from public/icons: nothing is bundled,
// the browser fetches only the icons a project actually shows. The icon is picked by exact file name first,
// then by extension; folders by name.
const BASE = `${import.meta.env.BASE_URL}icons/`;

const NAMES: Record<string, string> = {
  'package.json': 'npm', 'package-lock.json': 'npm', 'composer.json': 'php', 'composer.lock': 'lock',
  'artisan': 'laravel', 'dockerfile': 'docker', 'docker-compose.yml': 'docker', 'docker-compose.yaml': 'docker',
  '.dockerignore': 'docker', '.gitignore': 'git', '.gitattributes': 'git', '.gitmodules': 'git',
  'requirements.txt': 'python-misc', 'pyproject.toml': 'python-misc', 'pipfile': 'python-misc',
  'tsconfig.json': 'tsconfig', 'jsconfig.json': 'tsconfig', 'vite.config.js': 'vite', 'vite.config.ts': 'vite',
  'vite.config.mjs': 'vite', 'tailwind.config.js': 'tailwindcss', 'tailwind.config.ts': 'tailwindcss',
  'tailwind.config.cjs': 'tailwindcss', 'webpack.config.js': 'webpack', 'nginx.conf': 'nginx',
  'yarn.lock': 'yarn', 'pnpm-lock.yaml': 'pnpm', 'bun.lock': 'bun', 'bun.lockb': 'bun', 'cargo.lock': 'lock',
  'cargo.toml': 'rust', 'go.mod': 'go', 'go.sum': 'go', 'gemfile': 'ruby', 'gemfile.lock': 'lock', 'rakefile': 'ruby',
  'makefile': 'makefile', 'cmakelists.txt': 'cmake', '.editorconfig': 'editorconfig', '.babelrc': 'babel',
  '.prettierrc': 'prettier', '.eslintrc': 'eslint', '.eslintrc.json': 'eslint', '.eslintrc.js': 'eslint',
  'eslint.config.js': 'eslint', 'readme.md': 'readme', 'readme': 'readme', 'license': 'license', 'license.md': 'license',
  'license.txt': 'license', 'changelog.md': 'changelog', 'robots.txt': 'robots', 'manage.py': 'django',
  'todo.md': 'todo', 'jest.config.js': 'jest', 'vitest.config.ts': 'vitest',
};

const EXT: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'react', ts: 'typescript', mts: 'typescript',
  cts: 'typescript', tsx: 'react_ts', vue: 'vue', svelte: 'svelte', php: 'php', py: 'python', pyw: 'python',
  rb: 'ruby', erb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin', c: 'c', cpp: 'cpp',
  cc: 'cpp', cxx: 'cpp', h: 'h', hpp: 'hpp', cs: 'csharp', swift: 'swift', dart: 'dart', lua: 'lua', r: 'r',
  hs: 'haskell', scala: 'scala', ex: 'elixir', exs: 'elixir', pl: 'perl', pm: 'perl', clj: 'clojure', zig: 'zig',
  json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml', html: 'html', htm: 'html',
  ejs: 'html', css: 'css', scss: 'sass', sass: 'sass', less: 'css', md: 'markdown', mdx: 'mdx', markdown: 'markdown',
  env: 'tune', ini: 'settings', conf: 'settings', cfg: 'settings', sql: 'database', sqlite: 'database', db: 'database',
  sqlite3: 'database', lock: 'lock', sh: 'console', bash: 'console', zsh: 'console', ps1: 'powershell',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', ico: 'image', bmp: 'image', avif: 'image',
  svg: 'svg', pdf: 'pdf', zip: 'zip', gz: 'zip', tar: 'zip', woff: 'font', woff2: 'font', ttf: 'font', otf: 'font',
  mp3: 'audio', wav: 'audio', ogg: 'audio', mp4: 'video', webm: 'video', mov: 'video', log: 'log', txt: 'document',
  csv: 'document', http: 'http', map: 'javascript-map', pem: 'key', key: 'key', crt: 'certificate',
};

const FOLDERS: Record<string, string> = {
  src: 'src', source: 'src', app: 'app', apps: 'app', public: 'public', static: 'public', www: 'public',
  resources: 'resource', resource: 'resource', routes: 'routes', route: 'routes', config: 'config', configs: 'config',
  database: 'database', db: 'database', tests: 'test', test: 'test', __tests__: 'test', spec: 'test', specs: 'test',
  node_modules: 'node', vendor: 'packages', packages: 'packages', components: 'components', component: 'components',
  pages: 'views', views: 'views', templates: 'template', template: 'template', layouts: 'layout', layout: 'layout',
  assets: 'images', images: 'images', img: 'images', icons: 'images', media: 'images', '.git': 'git', '.github': 'github',
  docs: 'docs', doc: 'docs', dist: 'dist', build: 'dist', out: 'dist', api: 'api', controllers: 'controller',
  middleware: 'middleware', migrations: 'migrations', seeders: 'seeders', seeds: 'seeders', scripts: 'scripts',
  utils: 'utils', util: 'utils', helpers: 'helper', lib: 'lib', libs: 'lib', hooks: 'hook', store: 'store',
  stores: 'store', types: 'typescript', typings: 'typescript', styles: 'css', css: 'css', scss: 'sass', sass: 'sass',
  storage: 'archive', temp: 'temp', tmp: 'temp', cache: 'temp', logs: 'log', log: 'log', bin: 'tools', tools: 'tools',
  plugins: 'plugin', plugin: 'plugin', server: 'server', client: 'client', mocks: 'mock', mock: 'mock', __mocks__: 'mock',
  docker: 'docker', '.vscode': 'vscode', include: 'include', i18n: 'i18n', lang: 'i18n', locales: 'i18n', core: 'core',
  venv: 'environment', env: 'environment', '.venv': 'environment', models: 'class', model: 'class', shared: 'shared',
  features: 'features', jobs: 'job', mail: 'mail', queue: 'queue', policies: 'policy', theme: 'theme', themes: 'theme',
  ui: 'ui', fonts: 'font', audio: 'audio', video: 'video', videos: 'video', json: 'json', markdown: 'markdown',
  php: 'php', python: 'python', vue: 'vue', svelte: 'svelte', java: 'java', rust: 'rust', go: 'go', kotlin: 'kotlin',
  lua: 'lua', scala: 'scala', swift: 'swift', dart: 'dart', nginx: 'nginx', supabase: 'supabase', coverage: 'coverage',
  backup: 'backup', backups: 'backup', examples: 'examples', example: 'examples', svg: 'svg', stack: 'stack',
};

const iconFor = (name: string) => {
  const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
  if (NAMES[base]) return NAMES[base];
  if (base.endsWith('.blade.php')) return 'laravel';
  if (base.startsWith('.env')) return 'tune';
  if (/^dockerfile/.test(base)) return 'docker';
  const dot = base.lastIndexOf('.');
  return (dot >= 0 && EXT[base.slice(dot + 1)]) || 'document';
};

export function FileIcon({ name, className }: { name: string; className?: string }) {
  return <img src={`${BASE}file/${iconFor(name)}.svg`} alt="" aria-hidden="true" draggable={false} loading="lazy" className={cn('size-4 shrink-0', className)} />;
}

export function FolderIcon({ open, name = '', className }: { open: boolean; name?: string; className?: string }) {
  const key = FOLDERS[name.toLowerCase()] ?? 'base';
  return <img src={`${BASE}folder/${key}${open ? '-open' : ''}.svg`} alt="" aria-hidden="true" draggable={false} className={cn('size-4 shrink-0', className)} />;
}

// Real language and framework logos (Devicon, MIT). No logo for a language: a neutral code glyph.
const LANG_LOGOS = new Set(['c', 'cpp', 'csharp', 'java', 'python', 'javascript', 'typescript', 'go', 'rust', 'php', 'kotlin', 'swift',
  'ruby', 'dart', 'lua', 'bash', 'r', 'haskell', 'scala', 'elixir', 'perl', 'clojure', 'zig', 'sqlite', 'html', 'css', 'react', 'vue',
  'svelte', 'alpine', 'tailwind', 'laravel', 'django', 'flask', 'fastapi', 'express', 'next']);
// Project templates whose logo lives elsewhere: Node.js (file icons), the empty project (a folder).
const OTHER_LOGOS: Record<string, string> = { node: 'file/nodejs', blank: 'folder/base' };

export function LangIcon({ id, className }: { id: string; className?: string }) {
  const key = id === 'web' ? 'html' : id;
  if (OTHER_LOGOS[key]) return <img src={`${BASE}${OTHER_LOGOS[key]}.svg`} alt="" aria-hidden="true" draggable={false} className={cn('size-4 shrink-0', className)} />;
  if (!LANG_LOGOS.has(key)) return <img src={`${BASE}file/document.svg`} alt="" aria-hidden="true" draggable={false} className={cn('size-4 shrink-0', className)} />;
  return <img src={`${BASE}lang/${key}.svg`} alt="" aria-hidden="true" draggable={false} className={cn('size-4 shrink-0', className)} />;
}
