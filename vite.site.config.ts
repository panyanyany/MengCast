import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const root = new URL('./src/blank-site/', import.meta.url)
const previewHost = URL.parse(process.env.SITE_URL ?? '')?.hostname

// 默认入口只构建空白页面，模板页面和演示素材不进入静态产物。
export default defineConfig({
  root: fileURLToPath(root),
  appType: 'mpa',
  preview: {
    allowedHosts: previewHost ? [previewHost] : [],
  },
  plugins: [{
    name: 'mengcast-preview-routes',
    // 静态预览继续接受无尾斜杠的中文入口。
    configurePreviewServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url === '/zh' || request.url?.startsWith('/zh?')) {
          request.url = request.url.replace(/^\/zh/, '/zh/')
        }
        next()
      })
    },
  }],
  build: {
    outDir: fileURLToPath(new URL('./dist/site/client/', import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
      input: [
        fileURLToPath(new URL('index.html', root)),
        fileURLToPath(new URL('zh/index.html', root)),
      ],
    },
  },
})
