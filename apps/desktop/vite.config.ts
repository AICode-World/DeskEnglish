import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

/** Tauri 开发时固定端口，HMR 需等待 tauri.conf.json 中的 devUrl */
export default defineConfig({
  plugins: [vue()],
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    target: 'es2022',
  },
});
