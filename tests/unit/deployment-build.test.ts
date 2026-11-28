import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it } from 'vitest'
import { deploymentBuildPlan } from '../../scripts/build-full.ts'

const origins = { SITE_URL: 'https://site.example', API_URL: 'https://api.example' }
// 验证用户实际调用的默认命令，避免函数测试通过但包入口仍绕过目标校验。
it('完整pnpm build:full在编译前拒绝同源静态网站和API', () => {
  const result = spawnSync('pnpm', ['build:full'], {
    env: { ...process.env, ...origins, DEPLOY_TARGET: 'workers', API_URL: origins.SITE_URL },
    encoding: 'utf8', timeout: 120_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expect(result.stdout).not.toContain('vite v')
  expect(result.stderr).not.toContain(origins.SITE_URL)
}, 130_000)
it('默认Workers和VPS均构建静态前端，只选择对应独立后端且无远端发布', () => {
  const workers = deploymentBuildPlan(origins), native = deploymentBuildPlan({ ...origins, DEPLOY_TARGET: 'vps' })
  expect(workers.target).toBe('workers'); expect(native.target).toBe('vps')
  for (const plan of [workers, native]) {
    expect(plan.commands[0]).toContain('vite.static.config.ts')
    expect(plan.commands.every(command => !command.includes('deploy') || command.includes('--dry-run'))).toBe(true)
  }
  expect(workers.commands.flat()).toContain('vite.workers.config.ts')
  expect(workers.commands.flat()).not.toContain('vite.api.config.ts')
  expect(native.commands.flat()).toEqual(expect.arrayContaining(['vite.share.config.ts', 'vite.api.config.ts', 'vite.task.config.ts']))
  expect(native.commands.flat()).not.toContain('vite.workers.config.ts')
})
it('真实CLI在编译前拒绝非法目标和敏感地址，错误不回显输入', () => {
  for (const input of [{ DEPLOY_TARGET: 'invalid-private-canary' }, { API_URL: 'https://private-canary@api.example' }, { API_URL: origins.SITE_URL }]) {
    try {
      execFileSync(process.execPath, ['scripts/build-full.ts'], { env: { ...process.env, ...origins, ...input }, encoding: 'utf8', stdio: 'pipe' })
      throw new Error('Expected CLI rejection')
    } catch (error) {
      expect(error).toHaveProperty('status', 1)
      expect(String((error as { stderr: string }).stderr)).not.toContain('private-canary')
      expect(String((error as { stdout: string }).stdout)).not.toContain('vite')
    }
  }
})


it.each(['static', 'full'] as const)('%s CLI失败保留退出状态并指出目标及构建步骤', mode => {
  const directory = mkdtempSync(join(tmpdir(), 'static-build-cli-'))
  try {
    const executable = join(directory, 'pnpm'), capture = join(directory, 'args.json')
    writeFileSync(executable, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.BUILD_CAPTURE, JSON.stringify(process.argv.slice(2))); process.exit(17)\n')
    chmodSync(executable, 0o755)
    const result = spawnSync(process.execPath, [mode === 'static' ? 'scripts/build.ts' : 'scripts/build-full.ts'], {
      env: { ...process.env, PATH: directory + delimiter + process.env.PATH, BUILD_CAPTURE: capture, ...(mode === 'static' ? { DEPLOY_TARGET: 'not-a-backend', API_URL: 'invalid-api' } : { ...origins, DEPLOY_TARGET: 'workers' }) },
      encoding: 'utf8', timeout: 5000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(JSON.parse(readFileSync(capture, 'utf8'))).toEqual(['exec', 'vite', 'build', '--config', mode === 'static' ? 'vite.site.config.ts' : 'vite.static.config.ts'])
    expect(result.stderr).toContain(mode === 'static' ? 'Static site build failed' : 'Deployment build step failed (workers: vite.static.config.ts)')
    expect(result.stderr).toContain('status: 17')
    expect(result.stderr).not.toContain('invalid-api')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
