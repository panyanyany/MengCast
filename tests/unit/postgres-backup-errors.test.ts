import type { PoolClient } from 'pg'
import { afterEach, expect, it, vi } from 'vitest'
import { backupPostgres, type PostgresBackupDependencies } from '#/server/platform/postgres-backup'

const files = vi.hoisted(() => ({ rm: vi.fn() }))
// 在导出前制造真实能力边界故障；不运行子进程或创建临时文件。
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdtemp: async () => '/tmp/backup-error-fixture', rm: files.rm }))
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks() })

it('备份、回滚、释放和删除同时失败，保留主错误且逐项记录被抑制的次生错误', async () => {
  const primary = new Error('snapshot unavailable'), rollback = new Error('rollback unavailable')
  const release = new Error('release unavailable'), remove = new Error('remove unavailable')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  files.rm.mockRejectedValue(remove)
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql.startsWith('BEGIN')) return { rows: [] }
      throw sql === 'ROLLBACK' ? rollback : primary
    }),
    release: vi.fn(() => { throw release }),
  }
  // 这里只使用connect/query/release；断言限定在驱动适配边界。
  const deps: PostgresBackupDependencies = { pool: { connect: async () => client as unknown as PoolClient },
    connection: { service: 'unused', serviceFile: '/unused' }, schema: 'test', storage: {
      put: vi.fn(), get: vi.fn(), delete: vi.fn(), list: vi.fn(),
    } }
  await expect(backupPostgres(deps)).rejects.toBe(primary)
  expect(client.release).toHaveBeenCalledWith(true)
  expect(log.mock.calls).toEqual([
    ['PostgreSQL backup rollback failed', expect.objectContaining({ stage: 'query', callElapsedMs: expect.any(Number) })],
    ['PostgreSQL backup release failed', release],
    ['PostgreSQL backup temporary cleanup failed', remove],
  ])
  expect(files.rm).toHaveBeenCalledWith('/tmp/backup-error-fixture', { recursive: true, force: true })
})
