import { defineConfig } from 'vite';

// base is overridden in CI so the build works from /<repo>/ on GitHub Pages
export default defineConfig({
  base: process.env.VITE_BASE ?? '/',
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1600,
  },
});
