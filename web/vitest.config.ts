import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 不复用 vite.config.ts：那份配置会去读仓库根目录的 .env，测试结果不该跟着某台机器的密钥和地址变。
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.spec.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
    // 界面只认北京时间。测试固定跑在纽约时区，谁偷用了本机时区马上会露馅。
    env: { TZ: 'America/New_York', VITE_API_BASE_URL: '' },
    pool: 'forks',
    maxWorkers: 2,
    minWorkers: 1,
  },
});
