import { expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { DiagnosticPostgresPool } from '../../src/server/platform/database/postgres-pool'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import { capturePostgresFailure, postgresErrorLogValue, postgresFailureDetails } from '../../src/server/postgres-diagnostics'
import { withPostgresTransaction } from '../../src/server/platform/database/postgres-transactions'
import { createPostgresAdminRedeemStore } from '../../src/server/platform/database/postgres-admin-redeem-store'
import { createNativeHealthProbe } from '../../src/server/platform/native-health'

/** 回滚/释放失败不能替换主错误，也不能因保留主错而完全消失。 */
it('主错误原样抛出，同时报告回滚与释放错误', async () => {
  const primary = new Error('business'), rollback = new Error('rollback'), release = new Error('release')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const client = { async query(sql: string) {
    if (sql === 'ROLLBACK') throw rollback
    return { rows: [], rowCount: null }
  },
    release(discard: boolean) { expect(discard).toBe(true); throw release } } as unknown as PoolClient
  try {
    await expect(withPostgresTransaction({ async connect() { return client } }, async () => { throw primary })).rejects.toBe(primary)
    expect(log).toHaveBeenCalledWith('PostgreSQL rollback failed', expect.objectContaining({ stage: 'query', callElapsedMs: expect.any(Number) }))
    expect(log).toHaveBeenCalledWith('PostgreSQL release failed', release)
  } finally { log.mockRestore() }
})

/** 业务已处理的唯一冲突不记故障，运行时探针只输出安全诊断。 */
it('保留兑换码冲突对象，健康入口记录一次脱敏查询错误', async () => {
  const conflict = Object.assign(new Error('duplicate private-code'), {
    code: '23505', severity: 'ERROR', table: 'redeem_codes', constraint: 'redeem_codes_pkey', detail: 'private-code',
  })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: null })
    const client = { query, release: vi.fn() } as unknown as PoolClient
    query.mockResolvedValueOnce({ rows: [], rowCount: null }).mockRejectedValueOnce(conflict)
    const store = createPostgresAdminRedeemStore({ async connect() { return client } })
    await expect(store.createBatch({
      adminUserId: 'admin', auditId: 'audit', now: '2030-01-01', batchId: 'batch',
      codes: ['private-code'], credits: 1, maxUses: 1, creditValidDays: null, expiresAt: null, note: '',
    })).resolves.toEqual({ status: 'code_exists', cause: conflict })
    expect(log).not.toHaveBeenCalled()

    const unavailable = Object.assign(new Error('private-query-value'), { code: '57014', severity: 'ERROR', detail: 'private-query-value' })
    const probe = createNativeHealthProbe({ query: vi.fn().mockRejectedValue(unavailable) },
      { run: vi.fn().mockResolvedValue('PONG'), close: vi.fn() })
    await expect(probe()).resolves.toEqual({
      ok: false, live: true, dependencies: { database: 'unavailable', redis: 'ready' },
    })
    expect(log).toHaveBeenCalledExactlyOnceWith('[health] database unavailable', {
      stage: 'query', callElapsedMs: expect.any(Number), sqlState: '57014',
      stack: expect.stringContaining('tests/unit/transaction-diagnostics.test.ts'),
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-query-value')
  } finally { log.mockRestore() }
})


it('显式事务和 pool.query 都保留取连接失败阶段', async () => {
  const pool = new DiagnosticPostgresPool({ max: 1, connectionTimeoutMillis: 1000 })
  await pool.end()
  for (const call of [
    () => withPostgresTransaction(pool, async () => undefined),
    () => createPostgresDatabase(pool).execute('SELECT 1'),
  ]) {
    const error: unknown = await call().catch(cause => cause)
    expect(error).toBeInstanceOf(Error)
    expect(postgresFailureDetails(error)).toEqual({
      stage: 'acquire', callElapsedMs: expect.any(Number),
      pool: { total: 0, idle: 0, waiting: 0, max: 1, connectionTimeoutMs: 1000 },
    })
  }
})


it('只投影包含已采集数据库诊断的聚合异常', () => {
  const ordinary = new Error('ordinary failure')
  const unchanged = new AggregateError([ordinary], 'ordinary cleanup')
  expect(postgresErrorLogValue(unchanged)).toBe(unchanged)
  const databaseError = Object.assign(new Error('private-query-detail'), { severity: 'ERROR', code: '23505' })
  capturePostgresFailure(databaseError, 'query', performance.now())
  const mixed = new AggregateError([ordinary, databaseError], 'private-aggregate-detail')
  const projected = postgresErrorLogValue(mixed)
  expect(projected).toMatchObject({
    name: 'AggregateError',
    stack: expect.stringContaining('transaction-diagnostics.test.ts'),
    errors: [ordinary, { stage: 'query', sqlState: '23505' }],
  })
  expect(JSON.stringify(projected)).not.toMatch(/private-/)
})
