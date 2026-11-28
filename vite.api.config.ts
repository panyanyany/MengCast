import { defineConfig } from 'vite'

// 独立Node API产物不加载Start/Workers插件，不烘入环境或清理其它dist目录。
export default defineConfig({
  resolve: { tsconfigPaths: true },
  build: {
    ssr: 'src/runtime/native-api-main.ts', target: 'node24',
    outDir: 'dist/native-api', emptyOutDir: true, sourcemap: true,
    rolldownOptions: { output: { entryFileNames: 'main.mjs', format: 'es' } },
  },
})
