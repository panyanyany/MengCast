import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseRestoreArgs } from '../../scripts/restore-d1'
import { main } from '../../scripts/sync-secrets'

const seedCalls = vi.hoisted(() => [] as string[][])
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: (_bin: string, args: string[]) => { seedCalls.push(args) },
}))
// 上传配置测试使用合成文件清单，不依赖仓库是否附带演示视频；外部命令已隔离。
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>()
  return { ...original, readdirSync: (dir: string) => dir === join('seed', 'templates') ? ['fixture-source.mp4'] : original.readdirSync(dir) }
})
afterEach(() => { seedCalls.length = 0 })

it('密钥默认选后端配置，不能写到静态Worker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'backend-secrets-'))
  try {
    const file = join(dir, '.env')
    writeFileSync(file, 'SESSION_SECRET=\n')
    const calls: string[][] = []
    main(['--file', file], { gitIgnored: () => true, log: () => {}, wrangler: args => { calls.push(args); return { ok: true, output: '[]' } } })
    expect(calls[0]).toEqual(['secret', 'list', '--format', 'json', '-c', 'wrangler.backend.jsonc'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('doctor离线默认检查后端，不要求静态配置提供绑定', () => {
  const result = spawnSync(process.execPath, ['scripts/doctor.ts', '--offline'], { encoding: 'utf8' })
  expect(result.stdout).toContain('部署前体检：wrangler.backend.jsonc')
})

it('种子迁移和资源上传都显式指定后端配置', async () => {
  await import('../../scripts/seed-local')
  expect(seedCalls.length).toBeGreaterThan(1)
  expect(seedCalls.some(args => args.includes(join('seed', 'templates', 'fixture-source.mp4')))).toBe(true)
  for (const args of seedCalls) expect(args).toContain('wrangler.backend.jsonc')
})

it('恢复默认使用后端，显式旧配置仍按调用方输入执行', () => {
  expect(parseRestoreArgs(['--file', 'backup.gz', '--local']).config).toBe('wrangler.backend.jsonc')
  expect(parseRestoreArgs(['--file', 'backup.gz', '--local', '-c', 'fixture/wrangler.jsonc']).config).toBe('fixture/wrangler.jsonc')
})
