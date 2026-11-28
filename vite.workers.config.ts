import { defineConfig } from 'vite'
import { createProjectViteConfig } from './vite.config'

// 后端只拥有API、媒体、SEO与动态分享，静态网站单独构建。
export default defineConfig(createProjectViteConfig('workers-backend'))
