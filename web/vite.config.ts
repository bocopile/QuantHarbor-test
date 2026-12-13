import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { fakeApiPlugin } from './dev/fakeApi';

// 개발 서버는 PORT(미리보기 세션 포트)와 API_URL(또는 API_PORT)을 따른다.
// 브라우저는 같은 출처의 /api, /health로 요청하고 개발 서버가 API로 프록시한다.
const port = Number(process.env.PORT ?? 5310);
const apiTarget = process.env.API_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4310}`;

export default defineConfig({
  plugins: [react(), fakeApiPlugin()],
  server: {
    host: true,
    port,
    strictPort: true,
    allowedHosts: true,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
      '/health': { target: apiTarget, changeOrigin: true },
    },
  },
  preview: { host: true, port, strictPort: true, allowedHosts: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
    css: false,
  },
});
