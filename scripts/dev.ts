import { readProjectEnvironment } from '../src/build/project-environment.ts'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { deploymentBuildPlan } from './build-full.ts'
import { runDevelopmentProcesses } from './development-processes.ts'

/** 本地统一入口仅接受明确回环HTTP端口，公开部署使用构建产物与进程管理器。 */
export function developmentPlan(input: Record<string, string | undefined>): {
  target: 'workers' | 'vps'; apiPort: number; env: Record<string, string>; prepare: string[]; commands: { name: string; command: string; env: Record<string, string> }[]
} {
  if (input.APP_ENV && input.APP_ENV !== 'development') throw new Error('Development requires APP_ENV=development')
  const plan = deploymentBuildPlan({ ...input, SITE_URL: input.SITE_URL || 'http://127.0.0.1:3000', API_URL: input.API_URL || 'http://127.0.0.1:8788' })
  const port = (value: string) => {
    const url = new URL(value)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('Development requires explicit IPv4 loopback HTTP ports')
    return Number(url.port)
  }
  const sitePort = port(plan.site), apiPort = port(plan.api)
  const env = { DEPLOY_TARGET: plan.target, SITE_URL: plan.site, API_URL: plan.api, APP_ENV: 'development' }
  const commands = [{ name: 'frontend', command: `pnpm exec vite dev --config vite.static.config.ts --host 127.0.0.1 --port ${sitePort} --strictPort`, env }]
  const prepare = ['pnpm build:full']
  if (plan.target === 'workers') {
    prepare.push('pnpm seed:local')
    commands.push({ name: 'api', command: `node scripts/worker-dev.ts --config dist/workers/server/wrangler.json --port ${apiPort} --persist-to .wrangler/state`, env })
  } else {
    prepare.push('pnpm exec vite build --config vite.seed.config.ts', 'node dist/native-seed/main.mjs .local/runtime/api.json')
    commands.push({ name: 'api', command: 'node dist/native-api/main.mjs .local/runtime/api.json', env },
      { name: 'task', command: 'node dist/native-task/main.mjs .local/runtime/task.json', env })
  }
  return { target: plan.target, apiPort, env, prepare, commands }
}

/** 准备和常驻组都受同一信号管理；用户停止不会继续执行下一准备步骤。 */
export async function develop(input: Record<string, string | undefined> = readProjectEnvironment()): Promise<void> {
  const plan = developmentPlan(input)
  // 子进程继承实例配置；计划只携带公开覆盖，不把密钥放进命令行。
  const env = { ...input, ...plan.env }
  if (plan.target === 'vps') {
    const host = JSON.parse(await readFile('.local/runtime/api.json', 'utf8'))
    if (host.runtime?.listen?.host !== '127.0.0.1' || host.runtime?.listen?.port !== plan.apiPort) {
      throw new Error('Private API listen address must match development API_URL')
    }
    await readFile('.local/runtime/task.json', 'utf8')
  }
  for (const command of plan.prepare) {
    if (!await runDevelopmentProcesses([{ name: 'prepare', command, env }])) return
  }
  await runDevelopmentProcesses(plan.commands.map(command => ({ ...command, env: { ...input, ...command.env } })))
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void develop().catch(error => { console.error('Development failed', error); process.exitCode = 1 })
}
