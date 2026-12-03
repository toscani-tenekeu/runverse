import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WS } from './config.js';

export interface Template {
  id: string;
  name: string;
  group: 'PHP' | 'JavaScript' | 'Python' | 'Go' | 'Other';
  description: string;
  /** The command that starts the dev server (or runs the program), offered in the terminal. */
  dev: string;
  /** Dev server port to preview, when there is one. */
  port?: number;
  /** File opened first. */
  open: string;
}

// Built by ./scripts/workspaces.sh templates (docker/workspace/rootfs/usr/local/lib/rv-templates.sh).
export const TEMPLATES: Template[] = [
  { id: 'laravel', name: 'Laravel', group: 'PHP', description: 'Laravel with SQLite, Composer packages installed', dev: 'php artisan serve', port: 8000, open: 'routes/web.php' },
  { id: 'php', name: 'PHP', group: 'PHP', description: 'Plain PHP with the built-in web server', dev: 'php -S 0.0.0.0:8080', port: 8080, open: 'index.php' },
  { id: 'react', name: 'React', group: 'JavaScript', description: 'Vite + React', dev: 'npm run dev', port: 5173, open: 'src/App.jsx' },
  { id: 'vue', name: 'Vue', group: 'JavaScript', description: 'Vite + Vue 3', dev: 'npm run dev', port: 5173, open: 'src/App.vue' },
  { id: 'svelte', name: 'Svelte', group: 'JavaScript', description: 'Vite + Svelte', dev: 'npm run dev', port: 5173, open: 'src/App.svelte' },
  { id: 'next', name: 'Next.js', group: 'JavaScript', description: 'Next.js App Router, TypeScript, Tailwind', dev: 'npm run dev', port: 3000, open: 'app/page.tsx' },
  { id: 'express', name: 'Express', group: 'JavaScript', description: 'Node.js + Express, restarts on save', dev: 'npm run dev', port: 3000, open: 'index.js' },
  { id: 'node', name: 'Node.js', group: 'JavaScript', description: 'A plain Node.js program', dev: 'node index.js', open: 'index.js' },
  { id: 'django', name: 'Django', group: 'Python', description: 'Django in a virtualenv', dev: 'python manage.py runserver', port: 8000, open: 'mysite/urls.py' },
  { id: 'flask', name: 'Flask', group: 'Python', description: 'Flask in a virtualenv', dev: 'flask --app app run --debug', port: 5000, open: 'app.py' },
  { id: 'fastapi', name: 'FastAPI', group: 'Python', description: 'FastAPI + Uvicorn in a virtualenv', dev: 'fastapi dev main.py', port: 8000, open: 'main.py' },
  { id: 'python', name: 'Python', group: 'Python', description: 'A plain Python program', dev: 'python main.py', open: 'main.py' },
  { id: 'go', name: 'Go', group: 'Go', description: 'A Go module', dev: 'go run .', open: 'main.go' },
  { id: 'blank', name: 'Empty project', group: 'Other', description: 'An empty folder and a terminal', dev: 'ls -la', open: 'README.md' },
];

export const templateFile = (id: string) => join(WS.root, 'templates', `${id}.tar.gz`);
export const availableTemplates = () => TEMPLATES.filter(t => existsSync(templateFile(t.id)));
export const templateById = (id: string) => TEMPLATES.find(t => t.id === id);
