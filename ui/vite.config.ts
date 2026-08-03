import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite 配置:
// - 开发态 / preview 都把 /api 与 /events 转发到本地 Fastify(8080)
// - /events 是 SSE 端点,需要保留 chunked / 长连接,关闭 changeOrigin 干扰
const BACKEND = process.env.WOH_BACKEND_URL || 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: BACKEND,
        changeOrigin: true,
      },
      '/events': {
        target: BACKEND,
        changeOrigin: true,
        ws: false,
      },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': {
        target: BACKEND,
        changeOrigin: true,
      },
      '/events': {
        target: BACKEND,
        changeOrigin: true,
        ws: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
  },
});