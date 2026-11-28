import { defineConfig } from 'vite'
import { createProjectViteConfig } from './vite.config'

// 两个部署目标共用公开静态前端，不能因 API 在 Workers 就重新选择 CF SSR。
export default defineConfig(createProjectViteConfig('app-frontend'))
