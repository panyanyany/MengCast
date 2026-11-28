import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { expect, it } from 'vitest'
import { developmentPlan } from '../../scripts/dev.ts'

// 实际包入口必须在启动服务前拒绝生产；独占进程组确保旧入口失败时也不留开发进程。
it('完整pnpm dev:full拒绝生产环境且不启动常驻服务', async () => {
  const server = createServer()
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing isolated development port')
  await new Promise<void>(done => server.close(() => done()))
  const child = spawn('pnpm', ['dev:full', '--host', '127.0.0.1', '--port', String(address.port), '--strictPort'], {
    detached: true, env: { ...process.env, APP_ENV: 'production' }, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let timedOut = false, diagnostic = ''
  child.stderr.on('data', chunk => { diagnostic += String(chunk) })
  const timer = setTimeout(() => {
    timedOut = true
    if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM')
  }, 8000)
  let status: number | null
  try {
    status = await new Promise<number | null>((done, reject) => {
      child.once('error', reject); child.once('close', done)
    })
  } finally { clearTimeout(timer) }
  expect(timedOut).toBe(false)
  expect(status).toBe(1)
  expect(diagnostic.includes('Development requires APP_ENV=development')).toBe(true)
}, 20_000)

it('统一开发分别选择Workers或独立原生API/任务，先初始化且不把凭据插入命令', () => {
  const workers = developmentPlan({})
  expect(workers.prepare).toEqual(['pnpm build:full', 'pnpm seed:local'])
  expect(workers.commands.map(command => typeof command === 'string' ? command : command.name)).toEqual(['frontend', 'api'])
  const vps = developmentPlan({ DEPLOY_TARGET: 'vps', DATABASE_URL: 'private-database-value' })
  expect(vps.commands.map(command => typeof command === 'string' ? command : command.name)).toEqual(['frontend', 'api', 'task'])
  expect(vps.prepare.at(-1)).toContain('native-seed')
  expect(JSON.stringify(vps)).not.toContain('private-database-value')
})
it('拒绝公网地址、同origin和生产入口，真实CLI在启动任何服务前失败', () => {
  for (const input of [{ SITE_URL: 'https://site.example' }, { SITE_URL: 'http://127.0.0.1:8788' }, { APP_ENV: 'production' }]) {
    expect(() => developmentPlan(input)).toThrow()
  }
  expect(() => execFileSync(process.execPath, ['scripts/dev.ts'], {
    env: { ...process.env, APP_ENV: 'production' }, stdio: 'pipe', timeout: 5000,
  })).toThrow()
})
