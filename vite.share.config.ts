import { defineConfig } from 'vite'
import { createProjectViteConfig } from './vite.config'

// 动态分享单独编译Start入口与其配套client，不改变默认前端/Workers构建协议。
export default defineConfig(createProjectViteConfig('dynamic-share'))
