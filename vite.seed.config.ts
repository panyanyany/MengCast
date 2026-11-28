import { defineConfig } from 'vite'

// 独立初始化工具不加载HTTP/队列宿主，也不清理其它部署产物。
export default defineConfig({
  resolve: { tsconfigPaths: true },
  build: { ssr: 'src/runtime/native-seed-main.ts', target: 'node24', outDir: 'dist/native-seed', emptyOutDir: true,
    rolldownOptions: { output: { entryFileNames: 'main.mjs', format: 'es' } } },
})
