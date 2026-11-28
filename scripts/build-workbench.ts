import { copyFile, cp } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'vite'

// 浏览器资源和 Node 入口独立构建，运行期由 Node 读取本机配置。
const web = resolve('dist/workbench/web')
await build({
  configFile: false, root: 'src/workbench', base: '/ui/', publicDir: false,
  build: { outDir: web, emptyOutDir: true },
})
await Promise.all(['cat.jpg', 'dog.jpg'].map(name => copyFile('src/workbench/' + name, resolve(web, name))))
await cp('src/workbench/demo', resolve(web, 'demo'), { recursive: true })
await build({
  configFile: false,
  build: {
    ssr: true, target: 'node24', outDir: 'dist/workbench/bin', emptyOutDir: true,
    rolldownOptions: {
      input: {
        studio: 'scripts/mengcast-workbench.ts',
        mengcast: 'scripts/mengcast.ts',
        'public-topics': 'scripts/mengcast-public-topics.ts',
      },
      output: { entryFileNames: '[name].mjs', format: 'es' },
    },
  },
})
