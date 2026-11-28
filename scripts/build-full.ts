export interface BuildInput { [key: string]: string | undefined; SITE_URL?: string; API_URL?: string; DEPLOY_TARGET?: string }
import { readProjectEnvironment } from '../src/build/project-environment.ts'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { deployTarget, publicOrigin } from '../src/shared/urls.ts'

/** 编译目标与公开地址在启动编译器前校验，不把私有环境写入构建计划。 */
export function deploymentBuildPlan(input: BuildInput): { target: 'workers' | 'vps'; site: string; api: string; commands: string[][] } {
  const target = deployTarget(input.DEPLOY_TARGET)
  const site = publicOrigin(input.SITE_URL!), api = publicOrigin(input.API_URL!)
  if (site === api) throw new Error('Deployment build requires distinct website and API origins')
  const vite = (config: string) => ['exec', 'vite', 'build', '--config', config]
  const commands = [vite('vite.static.config.ts')]
  if (target === 'workers') {
    commands.push(vite('vite.workers.config.ts'), ['exec', 'wrangler', 'deploy', '--dry-run', '--config', 'wrangler.frontend.jsonc',
      '--outdir', 'dist/frontend-worker', '--var', `SITE_URL:${site}`, '--var', `API_URL:${api}`])
  } else commands.push(vite('vite.share.config.ts'), vite('vite.api.config.ts'), vite('vite.task.config.ts'))
  return { target, site, api, commands }
}

/** 顺序构建共享的前端与后端产物；任一步失败立即停止，不自动发布。 */
export function buildDeployment(input: BuildInput = readProjectEnvironment()): void {
  const plan = deploymentBuildPlan(input)
  const env = { ...input, DEPLOY_TARGET: plan.target, SITE_URL: plan.site, API_URL: plan.api }
  for (const args of plan.commands) {
    const result = spawnSync('pnpm', args, { env: env as NodeJS.ProcessEnv, stdio: 'inherit', cwd: fileURLToPath(new URL('..', import.meta.url)) })
    if (result.error || result.status !== 0) {
      const config = args[args.indexOf('--config') + 1]
      throw new Error(`Deployment build step failed (${plan.target}: ${config})`, {
        cause: result.error ?? { status: result.status, signal: result.signal },
      })
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { buildDeployment() }
  catch (error) { console.error(error); process.exitCode = 1 }
}
