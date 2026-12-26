import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  define: {
    global: 'globalThis',
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      buffer: 'buffer/',
    },
  },
  optimizeDeps: {
    exclude: ['@ozl/vcf', '@ozl/vcf-widgets', '@vcfdrop/svg-core'],
  },
  build: {
    target: 'es2022',
  },
});
