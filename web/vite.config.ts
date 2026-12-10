import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// SPA（非 SSR）：dev 时 /api 代理到 Express，避免跨域。
export default defineConfig(({ mode }) => {
  const projectRoot = import.meta.dirname;
  const env = loadEnv(mode, resolve(projectRoot, '..'), '');
  const apiPort = env.PORT || '3000';

  return {
    root: projectRoot,
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: `http://localhost:${apiPort}`,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: resolve(projectRoot, '../dist/web'),
      emptyOutDir: true,
    },
  };
});
