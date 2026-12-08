import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run dev:web` serves the UI with hot reload and proxies API calls to a daemon
// started with `npm run dev` (which allows the Vite origin).
const daemon = process.env.ASTERISM_DEV_DAEMON ?? 'http://127.0.0.1:7420';

export default defineConfig({
  root: fileURLToPath(new URL('./src/web', import.meta.url)),
  base: '/',
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('./dist/web', import.meta.url)),
    emptyOutDir: true,
    sourcemap: true,
    chunkSizeWarningLimit: 2000,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: daemon, changeOrigin: true, ws: true },
      // Not /auth: the sign-in link is the page's own (src/web/lib/signin.ts), served here.
      '/healthz': { target: daemon, changeOrigin: true },
    },
  },
});
