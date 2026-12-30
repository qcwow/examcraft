import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('react-dom') || id.includes('/react/')) return 'vendor-react';
          if (id.includes('/katex/')) return 'vendor-katex';
          if (id.includes('highlight.js') || id.includes('rehype-highlight') || id.includes('lowlight')) {
            return 'vendor-highlight';
          }
          if (id.includes('react-markdown') || id.includes('remark') || id.includes('rehype') || id.includes('mdast') || id.includes('hast') || id.includes('unified')) {
            return 'vendor-markdown';
          }
          if (id.includes('lucide-react')) return 'vendor-icons';
        },
      },
    },
  },
});
