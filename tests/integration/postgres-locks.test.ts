import { expect, test } from 'vitest'
import type { Pool } from 'pg'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { createPostgresHarness } from './postgres-harness'

/** 每个场景独占 schema，连接设置锁超时，失败时仍释放全部事务。 */
async function withAccounts(run: (pool: Pool) => Promise<void>) {
  const harness = await createPostgresHarness()
  const client = await harness.pool.connect()
  try {
    await migratePostgres(client)
    await client.query("INSERT INTO users(id,email,created_at,credits) VALUES ('a','a@test.invalid','2026-10-27',10),('b','b@test.invalid','2026-10-27',10)")
  } finally { client.release() }
  try { await run(harness.pool) } finally { await harness.close() }
}

/** 明确控制事务释放，不用时间等待推断另一个连接是否进入回调。 */
function barrier() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

/** 从数据库锁状态确认第二事务被阻塞；无锁实现会先进入回调并返回 false。 */
async function waitForBlocked(pool: Pool, entered: Promise<void>, blockerPid: number) {
  let cancelled = false
  const observed = (async () => {
    const deadline = Date.now() + 3000
    while (!cancelled && Date.now() < deadline) {
      const { rows } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1 = ANY(pg_blocking_pids(pid))", [blockerPid])
      if (rows.length) return true
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('未观察到账户锁等待')
  })()
  try { return await Promise.race([observed, entered.then(() => false)]) } finally { cancelled = true }
}

test.each([
  { first: ['a', 'a'], second: ['a'], expected: [12, 10] },
  { first: ['b', 'a'], second: ['a', 'b'], expected: [12, 12] },
])('并行账户请求串行读写且反序不死锁：$first / $second', async ({ first, second, expected }) => {
  await withAccounts(async (pool) => {
    let blockerPid = 0
    const ready = barrier()
    const release = barrier()
    const entered = barrier()
    const one = withPostgresAccountTransaction(pool, first, async (db) => {
      blockerPid = (await db.first<{ pid: number }>('SELECT pg_backend_pid() AS pid'))!.pid
      const balances = new Map<string, number>()
      for (const id of new Set(first)) {
        const row = await db.first<{ credits: number }>('SELECT credits FROM users WHERE id=$1', [id])
        balances.set(id, row!.credits)
      }
      ready.release()
      await release.promise
      for (const [id, balance] of balances) await db.execute('UPDATE users SET credits=$2 WHERE id=$1', [id, balance + 1])
    })
    await ready.promise
    const two = withPostgresAccountTransaction(pool, second, async (db) => {
      entered.release()
      for (const id of new Set(second)) {
        const row = await db.first<{ credits: number }>('SELECT credits FROM users WHERE id=$1', [id])
        await db.execute('UPDATE users SET credits=$2 WHERE id=$1', [id, row!.credits + 1])
      }
    })
    try { expect(await waitForBlocked(pool, entered.promise, blockerPid)).toBe(true) } finally {
      release.release()
      await Promise.all([one, two])
    }
    expect((await pool.query('SELECT credits FROM users ORDER BY id')).rows.map((row) => row.credits)).toEqual(expected)
  })
}, 10000)

test('空账户、缺失账户均拒绝回调；业务失败整体回滚且保留原错', async () => {
  await withAccounts(async (pool) => {
    let entered = false
    for (const ids of [[], [''], ['a', 'missing']]) {
      await expect(withPostgresAccountTransaction(pool, ids, async () => { entered = true })).rejects.toThrow()
    }
    expect(entered).toBe(false)
    const failure = new Error('账务步骤失败', { cause: new Error('根因') })
    await expect(withPostgresAccountTransaction(pool, ['b', 'a'], async (db) => {
      await db.execute('UPDATE users SET credits=99')
      throw failure
    })).rejects.toBe(failure)
    expect((await pool.query('SELECT credits FROM users ORDER BY id')).rows).toEqual([{ credits: 10 }, { credits: 10 }])
  })
})
