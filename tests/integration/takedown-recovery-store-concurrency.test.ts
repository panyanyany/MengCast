import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import { createD1TakedownRecoveryStore } from '../../src/server/platform/database/d1-takedown-recovery-store'
import { createPostgresTakedownRecoveryStore } from '../../src/server/platform/database/postgres-takedown-recovery-store'
import { setupTakedownRecoveryStoreFixture, recoveryNow, recoveryEligibleBefore } from './takedown-recovery-store-fixture'

type Fixture = Awaited<ReturnType<typeof setupTakedownRecoveryStoreFixture>>
type Snapshot = Fixture['before']
type AttemptResult = MediaCleanupOperationRow | null
const waiterNow = '2035-01-05T00:10:00.001Z'
const laterNow = '2035-01-05T00:15:00.000Z'
const command = { id: 'null-a', now: recoveryNow, eligibleBefore: recoveryEligibleBefore }

/** 十七表独立允许变化只有指定计划attempt，不从实际结果推导其它字段。 */
function attempted(before: Snapshot, id: string, now: string): Snapshot {
  return { ...before, media_cleanup_operations: before.media_cleanup_operations.map(row =>
    row.id === id ? { ...row, last_attempt_at: now } : row) }
}

/** 在启动时收集结果，避免等待锁期间异常变成未处理拒绝；finally仍结算每个任务。 */
function settle(promise: Promise<AttemptResult>): Promise<PromiseSettledResult<AttemptResult>> {
  return promise.then(value => ({ status: 'fulfilled' as const, value }),
    reason => ({ status: 'rejected' as const, reason }))
}

/** 只认指定holder真实阻塞指定waiter；轮询间隔不是锁存在的证据。 */
async function waitForBlocker(f: Fixture, holder: number, waiter: number) {
  for (let i = 0; i < 100; i++) {
    const { rows } = await f.h.pool!.query<{ blockers: number[] }>(
      'SELECT pg_blocking_pids($1) AS blockers', [waiter])
    if (rows[0]!.blockers.includes(holder)) return rows[0]!.blockers
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Expected the actual holder PID to block the recovery attempt')
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}恢复尝试条件认领竞争`, () => {
  it(backend === 'd1' ? 'SQLite-backed D1同SQL双facade唯一认领，不冒称两个真实Workers连接'
    : 'PG双专用连接并发仅一个完整认领，另一NULL，冷却到期后可再认领', async () => {
    const f = await setupTakedownRecoveryStoreFixture(backend)
    const clients: PoolClient[] = []
    const running: Promise<AttemptResult>[] = []
    try {
      if (f.h.pool) {
        clients.push(await f.h.pool.connect())
        clients.push(await f.h.pool.connect())
      }
      const first = f.h.d1 ? createD1TakedownRecoveryStore(f.h.d1) : createPostgresTakedownRecoveryStore(clients[0]!)
      const second = f.h.d1 ? createD1TakedownRecoveryStore(f.h.d1) : createPostgresTakedownRecoveryStore(clients[1]!)
      running.push(first.claimAttempt(command), second.claimAttempt(command))
      const results = await Promise.all(running)
      const original = f.operations.find(row => row.id === command.id)!
      expect(results.filter(row => row !== null)).toEqual([{ ...original, last_attempt_at: recoveryNow }])
      expect(results.filter(row => row === null)).toHaveLength(1)
      expect(await f.snapshot()).toEqual(attempted(f.before, command.id, recoveryNow))
      expect(await first.claimAttempt(command)).toBeNull()
      expect(await second.claimAttempt(command)).toBeNull()
      expect(await f.snapshot()).toEqual(attempted(f.before, command.id, recoveryNow))
      expect(await second.claimAttempt({ ...command, now: laterNow, eligibleBefore: recoveryNow }))
        .toEqual({ ...original, last_attempt_at: laterNow })
      expect(await f.snapshot()).toEqual(attempted(f.before, command.id, laterNow))
    } finally {
      await Promise.allSettled(running)
      for (const client of clients) client.release()
      await f.h.close()
    }
  })
})

for (const mode of ['attempt-commit', 'attempt-rollback', 'completed-commit'] as const) {
  it(`PG真实锁等待后重核${mode}；A未释放时B已真实提交，完整十七表保持`, async () => {
    const f = await setupTakedownRecoveryStoreFixture('postgres')
    let holder: PoolClient | undefined, waiter: PoolClient | undefined, independent: PoolClient | undefined
    let transactionOpen = false
    let pending: Promise<PromiseSettledResult<AttemptResult>> | undefined
    try {
      holder = await f.h.pool!.connect()
      waiter = await f.h.pool!.connect()
      independent = await f.h.pool!.connect()
      // 回归若意外扩大锁范围，原生超时使finally仍能释放A及结算等待任务。
      await waiter.query("SET lock_timeout='5s'")
      await independent.query("SET lock_timeout='2s'")
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      const waiterPid = (await waiter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      expect(waiterPid).not.toBe(holderPid)
      await holder.query('BEGIN')
      transactionOpen = true
      // 事务只构造等待者必须重核的新持久资格，不冒称运行领域完成或任何effects。
      if (mode === 'completed-commit') {
        await holder.query("UPDATE media_cleanup_operations SET status='completed',completed_at=$1 WHERE id='null-a'", [recoveryNow])
      } else {
        const result = await createPostgresTakedownRecoveryStore(holder).claimAttempt(command)
        expect(result).toEqual({ ...f.operations.find(row => row.id === 'null-a')!, last_attempt_at: recoveryNow })
      }
      pending = settle(createPostgresTakedownRecoveryStore(waiter).claimAttempt({ ...command, now: waiterNow }))
      const blockers = await waitForBlocker(f, holderPid, waiterPid)
      expect(blockers).toContain(holderPid)

      // 使用池中的第三实际连接完成B的自动提交；A锁和等待者仍真实存在。
      const bResult = await createPostgresTakedownRecoveryStore(independent).claimAttempt({ ...command, id: 'null-b' })
      expect(bResult).toEqual({ ...f.operations.find(row => row.id === 'null-b')!, last_attempt_at: recoveryNow })
      const bCommitted = attempted(f.before, 'null-b', recoveryNow)
      expect(await f.snapshot()).toEqual(bCommitted)
      expect(await waitForBlocker(f, holderPid, waiterPid)).toContain(holderPid)
      process.stdout.write(`recovery native lock evidence ${JSON.stringify({ mode, holderPid, waiterPid, blockers,
        bCommittedBeforeARelease: true })}\n`)

      await holder.query(mode === 'attempt-rollback' ? 'ROLLBACK' : 'COMMIT')
      transactionOpen = false
      const original = f.operations.find(row => row.id === 'null-a')!
      const expectedResult = mode === 'attempt-rollback' ? { ...original, last_attempt_at: waiterNow } : null
      expect(await pending).toEqual({ status: 'fulfilled', value: expectedResult })
      const expected = mode === 'completed-commit'
        ? { ...bCommitted, media_cleanup_operations: bCommitted.media_cleanup_operations.map(row =>
          row.id === 'null-a' ? { ...row, status: 'completed', completed_at: recoveryNow } : row) }
        : attempted(bCommitted, 'null-a', mode === 'attempt-rollback' ? waiterNow : recoveryNow)
      expect(await f.snapshot()).toEqual(expected)
      // 等待者已结束且连接仍可使用；本轮再次认领A/B均不能越过新资格。
      const next = createPostgresTakedownRecoveryStore(waiter)
      expect(await next.claimAttempt(command)).toBeNull()
      expect(await next.claimAttempt({ ...command, id: 'null-b' })).toBeNull()
      expect(await f.snapshot()).toEqual(expected)
    } finally {
      try {
        if (transactionOpen && holder) await holder.query('ROLLBACK')
      } finally {
        if (pending) await pending
        holder?.release()
        waiter?.release()
        independent?.release()
        await f.h.close()
      }
    }
  })
}
