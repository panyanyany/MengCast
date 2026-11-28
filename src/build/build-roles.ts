import type { DeployTarget } from '../shared/urls'

export type BuildRole = 'static-site' | 'legacy' | 'app-frontend' | 'workers-backend' | 'dynamic-share'

/** 构建角色决定编译器和产物位置，公开目标只决定浏览器访问哪个 API。 */
export function resolveBuildRole(role: BuildRole, configuration: { siteUrl: string; target?: DeployTarget }) {
  if (!['static-site', 'legacy', 'app-frontend', 'workers-backend', 'dynamic-share'].includes(role)) throw new Error('Invalid build role')
  if (role === 'workers-backend' && configuration.target !== 'workers') throw new Error('Workers backend requires the workers target')
  const staticFrontend = role === 'static-site' || role === 'app-frontend'
  const directories: Record<BuildRole, string> = { 'static-site': 'dist/site', 'dynamic-share': 'dist/dynamic-share', 'app-frontend': 'dist/frontend', 'workers-backend': 'dist/workers', legacy: 'dist' }
  const root = directories[role]
  return {
    cloudflare: role === 'workers-backend' || role === 'legacy' && configuration.target === 'workers',
    prerender: staticFrontend || role === 'legacy' && configuration.target === 'vps',
    // 预渲染请求URL和监听都固定IPv4回环，不依赖localhost双栈解析顺序。
    preview: staticFrontend || role === 'legacy' && configuration.target === 'vps' ? { host: '127.0.0.1' } : undefined,
    // 不在 dist 或共享父目录清理；每个 Vite 环境仅拥有自己的叶目录。
    build: role === 'legacy' ? undefined : { outDir: root, assetsDir: staticFrontend ? 'assets' : 'backend-assets' },
    environments: role === 'legacy' ? undefined : {
      client: { build: { outDir: `${root}/client`, emptyOutDir: true } },
      ssr: { build: { outDir: `${root}/${staticFrontend ? 'render' : 'server'}`, emptyOutDir: true } },
    },
  }
}
