import { defineConfig } from 'vite';

// Vite = dev server + bundler. Zero-config start; add plugins later if needed.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    // Assets are small; keep them inline to keep single-page load simple.
    assetsInlineLimit: 100 * 1024,
  },
  server: {
    port: 5173,
    open: true,
  },
});