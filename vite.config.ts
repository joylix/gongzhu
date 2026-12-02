import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    // 绑定所有网卡，便于同一局域网内的其他机器访问开发服务器。
    host: true,
    port: 5173,
    proxy: {
      // 开发时把 /ws 代理到联机服务端，生产模式由服务端同端口托管。
      '/ws': {
        target: process.env.VITE_WS_TARGET || 'ws://127.0.0.1:8787',
        ws: true,
      },
    },
  },
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/__tests__/setup.ts'],
    globals: true,
    // 多种子模拟与 UI 端到端测试在慢机器/并行负载下会超过默认 5s，
    // 统一放宽到 20s，避免偶发超时掩盖真实失败。
    testTimeout: 20000,
  },
});
