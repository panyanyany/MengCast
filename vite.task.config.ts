import { defineConfig } from 'vite'

// 任务产物与API/Start互不清理，不烘入环境、凭据或私有运行周期。
export default defineConfig({
  resolve: { tsconfigPaths: true },
  build: {
    ssr: 'src/runtime/native-task-main.ts', target: 'node24',
    outDir: 'dist/native-task', emptyOutDir: true, sourcemap: true,
    rolldownOptions: { output: { entryFileNames: 'main.mjs', format: 'es' } },
  },
})
