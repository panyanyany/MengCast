import { expect } from 'vitest'
import type { Pool } from 'pg'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import type { setupMediaRetentionFixture } from './media-retention-fixture'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionFixture>>
export type RetentionRaceSnapshot = Fixture['before']

/** 每个任务启动即观察完成/原始拒绝，不把未知错误转成成功返回。 */
export function settleRetention<T>(task: Promise<T>): Promise<PromiseSettledResult<T>> {
  return task.then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }))
}

/** 计时仅是失败上限；成功必须来自真实SQL/COMMIT或指定PID依赖。 */
export async function boundedRetention<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Retention transaction missed bounded progress')), 5000)
    })])
  } finally { clearTimeout(timer) }
}

/** 专用连接仅在真实COMMIT前停一次；不修改SQL、参数、结果或驱动异常。 */
export async function openRetentionRaceClient(pool: Pool, pauseCommit = false) {
  const client = await pool.connect()
  let releaseGate: () => void = () => {}, entered: () => void = () => {}
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const reached = new Promise<void>(resolve => { entered = resolve })
  let paused = false, transactionOpen = false, releases = 0
  let ended: 'COMMIT' | 'ROLLBACK' | null = null
  try {
    await client.query("SET lock_timeout='5s'")
    const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
    const proxy = new Proxy(client, { get(target, key) {
      if (key === 'release') return () => { releases++ }
      if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
        if (sql === 'COMMIT' && pauseCommit && !paused) {
          paused = true
          entered()
          await gate
        }
        const result = await target.query(sql, parameters)
        if (sql === 'BEGIN') transactionOpen = true
        if (sql === 'COMMIT' || sql === 'ROLLBACK') { ended = sql; transactionOpen = false }
        return result
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    return { pool: { connect: async () => proxy }, pid, reached, releaseGate,
      ended: () => ended, releases: () => releases,
      /** 调用方先开全部门并结算任务；仍开着的事务必须回滚后才物理归还连接。 */
      async close() {
        releaseGate()
        try { if (transactionOpen) await client.query('ROLLBACK') } finally { client.release() }
      },
    }
  } catch (error) { client.release(); throw error }
}

/** 尝试关闭全部物理连接后再报告清理错误，避免首个拒绝跳过其余release。 */
export async function closeRetentionRaceClients(clients: ReadonlyArray<{ close(): Promise<void> }>) {
  const closed = await Promise.allSettled(clients.map(client => client.close()))
  const failed = closed.filter(result => result.status === 'rejected')
  if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'Retention race client cleanup failed')
}

/** 只接受指定holder实际阻塞指定waiter；任务提前结束不能冒充等待证据。 */
export async function waitRetentionBlocker(pool: Pool, holder: number, waiter: number,
  task: Promise<PromiseSettledResult<unknown>>) {
  let stop = false
  const observation = (async () => {
    for (let i = 0; i < 100 && !stop; i++) {
      const result = await pool.query<{ blockers: number[] }>('SELECT pg_blocking_pids($1) AS blockers', [waiter])
      if (result.rows[0]!.blockers.includes(holder)) return result.rows[0]!.blockers
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('Expected actual retention holder PID in pg_blocking_pids')
  })()
  try {
    return await Promise.race([observation, task.then(result => {
      if (result.status === 'rejected') throw result.reason
      throw new Error('Retention waiter completed before observed blocking')
    })])
  } finally { stop = true }
}

/** 计划与目标来自已知种子，不从actual认领结果回填owner、key或时间。 */
export function expectedRetentionClaim(source: { id: string; userId: string; key: string; hash: string | null }, now: string) {
  const operation: MediaCleanupOperationRow = {
    id: `retention_upload:${source.id}`, kind: 'retention_upload', status: 'prepared',
    created_at: now, prepared_at: now, completed_at: null, last_attempt_at: null,
    source_id: null, report_id: null, action: null, admin_id: null, resolution_note: null,
    source_upload_id: source.id, source_user_id: source.userId, source_r2_key: source.key,
    source_sha256: source.hash, source_upload_expired_at: null, sha256: null,
  }
  const targets: MediaCleanupTargetRow[] = [{ operation_id: operation.id, kind: 'upload', target_id: source.id,
    user_id: source.userId, r2_key: source.key, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 }]
  return { operation, targets }
}

/** 独立允许变更只有本来源expired及新增字面计划/目标；其余十七表保持。 */
export function withRetentionClaim(before: RetentionRaceSnapshot, claim: ReturnType<typeof expectedRetentionClaim>): RetentionRaceSnapshot {
  return { ...before,
    uploads: before.uploads.map(row => row.id === claim.operation.source_upload_id
      ? { ...row, expired_at: claim.operation.created_at } : row),
    media_cleanup_operations: [...before.media_cleanup_operations, { ...claim.operation }],
    media_cleanup_targets: [...before.media_cleanup_targets, ...claim.targets.map(row => ({ ...row }))],
  }
}

/** 全行与三账同时核对；物理Set只和预先已知全集比较，不宣称实际R2。 */
export async function assertRetentionRaceSnapshot(f: Fixture, expected: RetentionRaceSnapshot, knownKeys: readonly string[]) {
  const actual = await f.snapshot()
  const sorted = (state: RetentionRaceSnapshot) => Object.fromEntries(Object.entries(state).map(([table, rows]) =>
    [table, [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]))
  expect(Object.keys(actual)).toHaveLength(17)
  expect(sorted(actual)).toEqual(sorted(expected))
  for (const user of actual.users) {
    expect(actual.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0))
      .toBe(Number(user.credits))
    expect(actual.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0))
      .toBe(Number(user.credits))
  }
  expect([...f.present].sort()).toEqual([...knownKeys].sort())
}
