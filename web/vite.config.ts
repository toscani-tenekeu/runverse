import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Shown in Settings. Docker builds pass these in (scripts/deploy.sh); package.json is the fallback.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string };

export default defineConfig({
  base: '/app/',
  define: {
    __RUNVERSE_VERSION__: JSON.stringify(process.env.RUNVERSE_VERSION || pkg.version || 'dev'),
    __RUNVERSE_COMMIT__: JSON.stringify(process.env.RUNVERSE_COMMIT || ''),
  },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { proxy: { '/api': process.env.API_URL ?? 'http://localhost:8085' } },
});
