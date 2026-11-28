import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 默认只编译静态站；不解析实例环境文件或为缺失后端配置降级。 */
export function buildStaticSite(): void {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const result = spawnSync('pnpm', ['exec', 'vite', 'build', '--config', 'vite.site.config.ts'], { cwd: root, stdio: 'inherit', env: process.env })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Static site build failed', { cause: { status: result.status, signal: result.signal } })
  // 旧 Cloudflare 插件留下的重定向会让裸 Wrangler 命令误选后端，只在构建成功后移除。
  rmSync(new URL('../.wrangler/deploy/config.json', import.meta.url), { force: true })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { buildStaticSite() }
  catch (error) { console.error(error); process.exitCode = 1 }
}
