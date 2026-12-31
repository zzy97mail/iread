import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const packageJson = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(packageJson.version || '0.0.0') },
  plugins: [react(), {
    name: 'iread-offline', apply: 'build',
    writeBundle({ dir }) {
      if (!dir) throw new Error('Missing build directory');
      const template = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
      const hash = createHash('sha256').update(template);
      const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => join(entry.parentPath, entry.name).slice(dir.length).replaceAll('\\', '/'))
        .filter(path => /^\/(assets\/|foliate\/|index\.html$|manifest\.webmanifest$|icon\.svg$)/.test(path)).sort();
      for (const path of paths) hash.update(path).update(readFileSync(join(dir, path)));
      writeFileSync(join(dir, 'sw.js'), template.replace('__VERSION__', hash.digest('hex').slice(0, 16))
        .replace('/*ASSETS*/[]', JSON.stringify(paths)));
    },
  }],
  base: '/',
  build: {
    outDir: 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input: { main: 'index.html' },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
    },
  },
});
