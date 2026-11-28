import { expect, it } from 'vitest'
import type { Pool } from 'pg'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness } from './business-harness'

const now = '2026-10-27T00:00:00.000Z'
const command = { generationId: 'g', code: 'provider_failed', message: 'Provider failed', now }

/** 每个场景独占真实 PG schema，初始任务尚无退款或扣费分配。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.pool!.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com',$1),('other','other@example.com',$1)", [now])
  await h.pool!.query(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,created_at,updated_at)
    VALUES ('g','u','t','d',5,7,'upload','mock','processing',$1,$1)`, [now])
  let original: unknown
  let originalStack: string | undefined
  const observed = new Proxy(h.pool!, { get(target, key) {
    if (key === 'connect') return async () => new Proxy(await target.connect(), { get(client, property) {
      const value = Reflect.get(client, property)
      if (property === 'query') return async (...args: unknown[]) => {
        try { return await Reflect.apply(value, client, args) } catch (error) {
          original = error
          originalStack = error instanceof Error ? error.stack : undefined
          throw error
        }
      }
      return typeof value === 'function' ? value.bind(client) : value
    } })
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { ...h, store: createPostgresGenerationFailureStore(observed), original: () => original, originalStack: () => originalStack }
}

it('旧任务失败退款提交一次永久批次，重跑完整证明后返回 false', async () => {
  const h = await setup()
  try {
    expect(await h.store.fail(command)).toBe(true)
    expect(await h.store.fail(command)).toBe(false)
    expect((await h.pool!.query("SELECT credits FROM users WHERE id='u'")).rows).toEqual([{ credits: 7 }])
    expect((await h.pool!.query('SELECT source,amount,remaining,expires_at,created_at FROM credit_grants')).rows)
      .toEqual([{ source: 'generation_refund', amount: 7, remaining: 7, expires_at: null, created_at: now }])
    await postPostgresLedger(h.pool!, { userId: 'u', delta: -7, reason: 'generation', idempotencyKey: 'generation:next' })
    expect(await h.store.fail(command)).toBe(false)
  } finally { await h.close() }
})

/** 两批真实扣费，退款必须保留原有效期，不能再造永久批次。 */
async function spent(pool: Pool) {
  await postPostgresLedger(pool, { userId: 'u', delta: 4, reason: 'purchase', idempotencyKey: 'order:a', refId: 'a', expiresAt: '2090-01-01' })
  await postPostgresLedger(pool, { userId: 'u', delta: 6, reason: 'purchase', idempotencyKey: 'order:b', refId: 'b' })
  await postPostgresLedger(pool, { userId: 'u', delta: -7, reason: 'generation', idempotencyKey: 'generation:g', refId: 'g' })
  await pool.query("UPDATE credit_grants SET expires_at='2020-01-01' WHERE ref_id='a'")
}

/** 比较所有任务与三账数据，不以错误码代替原子性证明。 */
async function snapshot(pool: Pool) {
  const rows = []
  for (const table of ['users', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations']) {
    rows.push((await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows)
  }
  return rows
}

it('同任务并发仅一次转换和原路退款，之后稳定键重跑不重复', async () => {
  const h = await setup()
  try {
    await spent(h.pool!)
    const results = await Promise.all(Array.from({ length: 6 }, () => h.store.fail(command)))
    expect(results.filter(Boolean)).toHaveLength(1)
    const before = await snapshot(h.pool!)
    expect(await h.store.fail(command)).toBe(false)
    expect(await snapshot(h.pool!)).toEqual(before)
    expect((await h.pool!.query('SELECT ref_id,remaining,expires_at FROM credit_grants ORDER BY ref_id')).rows)
      .toEqual([{ ref_id: 'a', remaining: 4, expires_at: '2020-01-01' }, { ref_id: 'b', remaining: 6, expires_at: null }])
    expect((await h.pool!.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'")).rows)
      .toEqual([{ delta: 7, idempotency_key: 'generation_refund:g' }])
    expect((await h.pool!.query('SELECT status,refunded,error_code,error_message,completed_at FROM generations')).rows)
      .toEqual([{ status: 'failed', refunded: 1, error_code: command.code, error_message: command.message, completed_at: now }])
  } finally { await h.close() }
})

it('零费用不创建零额批次；缺失和成功任务不改变数据', async () => {
  const h = await setup()
  try {
    await h.pool!.query('UPDATE generations SET credits_cost=0')
    expect(await h.store.fail(command)).toBe(true)
    expect(await h.store.fail(command)).toBe(false)
    expect((await h.pool!.query('SELECT * FROM credit_grants')).rows).toEqual([])
    expect((await h.pool!.query('SELECT delta FROM credit_ledger')).rows).toEqual([{ delta: 0 }])
    await h.pool!.query("UPDATE generations SET status='succeeded'")
    const before = await snapshot(h.pool!)
    expect(await h.store.fail(command)).toBe(false)
    expect(await h.store.fail({ ...command, generationId: 'missing' })).toBe(false)
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

/** 观察实际后端的锁等待，避免定时猜测竞争窗口。 */
async function blocked(pool: Pool, pid: number, pending: Promise<unknown>) {
  let stop = false
  const observe = (async () => {
    const deadline = Date.now() + 3000
    while (!stop && Date.now() < deadline) {
      if ((await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('未观察到真实锁等待')
  })()
  try { await Promise.race([observe, pending.then(() => { throw new Error('请求未等待锁便已结束') })]) }
  finally { stop = true }
}

it.each([
  ['users', "UPDATE generations SET user_id='other'", true],
  ['users', "UPDATE generations SET status='succeeded'", false],
  ['users', "DELETE FROM users WHERE id='u'", false],
  ['generations', "UPDATE generations SET status='succeeded'", false],
] as const)('等待%s锁后复核变化：%s', async (table, change, rejects) => {
  const h = await setup()
  const holder = await h.pool!.connect()
  let pending: Promise<{ value?: boolean; error?: unknown }> | undefined
  try {
    await holder.query('BEGIN')
    await holder.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [table === 'users' ? 'u' : 'g'])
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.fail(command).then((value) => ({ value }), (error: unknown) => ({ error }))
    await blocked(h.pool!, pid, pending)
    await holder.query(change)
    await holder.query('COMMIT')
    const result = await pending
    if (rejects) expect(result.error).toMatchObject({ message: 'Generation refund ownership mismatch' })
    else expect(result).toEqual({ value: false })
    expect((await h.pool!.query("SELECT * FROM credit_ledger WHERE reason='generation_refund'")).rows).toEqual([])
    expect((await h.pool!.query('SELECT * FROM credit_grants')).rows).toEqual([])
  } finally {
    await holder.query('ROLLBACK')
    holder.release()
    await pending
    await h.close()
  }
})

it.each([
  "UPDATE credit_allocations SET amount=amount-1 WHERE grant_id=(SELECT id FROM credit_grants WHERE ref_id='a')",
  "UPDATE credit_grants SET user_id='other' WHERE ref_id='a'",
])('损坏的原分配拒绝且不提交失败标记：%s', async (change) => {
  const h = await setup()
  try {
    await spent(h.pool!)
    await h.pool!.query(change)
    const before = await snapshot(h.pool!)
    await expect(h.store.fail(command)).rejects.toThrow('Generation allocation mismatch')
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

it.each([
  "UPDATE generations SET status='failed',refunded=1",
  "UPDATE generations SET status='failed',refunded=0",
  "UPDATE generations SET status='processing',refunded=1",
])('伪终态或不完整退款明确拒绝：%s', async (change) => {
  const h = await setup()
  try {
    await h.pool!.query(change)
    const before = await snapshot(h.pool!)
    await expect(h.store.fail(command)).rejects.toThrow(/Generation refund/)
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

it.each(['ledger', 'wrong-ledger', 'fallback'] as const)('eligible 已有%s记录不能改 failed 后假装完成', async (kind) => {
  const h = await setup()
  try {
    if (kind !== 'fallback') {
      await h.pool!.query(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,created_at)
        VALUES ('occupied','u',7,$2,'g','generation_refund:g',$1)`, [now, kind === 'ledger' ? 'generation_refund' : 'purchase'])
    } else {
      await h.pool!.query(`INSERT INTO credit_grants(id,user_id,source,ref_id,amount,remaining,created_at)
        VALUES ('extra','u','generation_refund','g',7,7,$1)`, [now])
    }
    const before = await snapshot(h.pool!)
    await expect(h.store.fail(command)).rejects.toThrow('Generation already has refund records before failure')
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

it.each([
  ['legacy', "UPDATE credit_ledger SET delta=6 WHERE reason='generation_refund'"],
  ['legacy', "UPDATE credit_grants SET created_at='2026-10-28' WHERE source='generation_refund'"],
  ['allocation', "UPDATE credit_grants SET user_id='other' WHERE ref_id='a'"],
  ['allocation', "UPDATE credit_allocations SET amount=amount-1 WHERE grant_id=(SELECT id FROM credit_grants WHERE ref_id='a')"],
] as const)('重复必须验证完整历史，损坏不能返回 false：%s / %s', async (kind, change) => {
  const h = await setup()
  try {
    if (kind === 'allocation') await spent(h.pool!)
    expect(await h.store.fail(command)).toBe(true)
    await h.pool!.query(change)
    const before = await snapshot(h.pool!)
    await expect(h.store.fail(command)).rejects.toThrow(/Generation refund/)
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

it.each(['check', 'unique'] as const)('末尾未知%s保留驱动对象与堆栈，所有写入回滚', async (kind) => {
  const h = await setup()
  try {
    if (kind === 'check') {
      await h.pool!.query('ALTER TABLE users ADD CONSTRAINT unknown_refund_balance CHECK(credits<=0)')
    } else {
      await h.pool!.query('ALTER TABLE credit_grants ADD CONSTRAINT unknown_refund_source UNIQUE(source)')
      await postPostgresLedger(h.pool!, { userId: 'other', delta: 1, reason: 'generation_refund', idempotencyKey: 'unrelated' })
    }
    const before = await snapshot(h.pool!)
    const error = await h.store.fail(command).catch((failure: unknown) => failure)
    expect(error).toBe(h.original())
    expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: `unknown_refund_${kind === 'check' ? 'balance' : 'source'}`, stack: h.originalStack() })
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})
