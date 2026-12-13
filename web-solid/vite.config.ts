import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';

// Shown in Settings. Docker builds pass these in (scripts/deploy.sh); package.json is the fallback.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string };

// Versions of the libraries the frontend frameworks are bundled with in the browser, shown next to their names.
// (React, Vue, Svelte, Preact and Alpine are payloads of the in-browser framework starters, see vendor/.)
const installed = (name: string) => {
  try { return (JSON.parse(readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url), 'utf8')) as { version?: string }).version ?? ''; }
  catch { return ''; }
};
const FRAMEWORK_VERSIONS = {
  react: installed('react'), vue: installed('vue'), svelte: installed('svelte'), preact: installed('preact'),
  alpine: installed('alpinejs'), tailwind: installed('@tailwindcss/browser'),
};

// In production nginx serves /editor and /s/* with /app/index.html; do the same on the dev server.
const appRoutes: Plugin = {
  name: 'runverse-app-routes',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url && /^\/(editor|s)(\/|$|\?)/.test(req.url)) req.url = '/app/index.html';
      next();
    });
  },
};

export default defineConfig({
  base: '/app/',
  define: {
    __RUNVERSE_VERSION__: JSON.stringify(process.env.RUNVERSE_VERSION || pkg.version || 'dev'),
    __RUNVERSE_COMMIT__: JSON.stringify(process.env.RUNVERSE_COMMIT || ''),
    __FRAMEWORK_VERSIONS__: JSON.stringify(FRAMEWORK_VERSIONS),
  },
  plugins: [solid(), appRoutes],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { proxy: { '/api': process.env.API_URL ?? 'http://localhost:8085' } },
});
