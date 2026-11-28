import { expect, it } from 'vitest'
import { failGeneration } from '../../src/server/generation-failure'
import { failGeneration as failWorkersGeneration } from '../../src/server/platform/workers-generation'
import { ledgerStatements } from '../../src/server/credits'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const seed = { userId: 'owner', orderId: 'order', generationId: 'generation' }
/** 通过真正入账、原始批次扣费建立退款前状态；代理仅观测驱动错误。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  for (const [key, amount, expiresAt] of [['first', 4, '2099-01-01'], ['second', 16, null]] as const) {
    const entry = { userId: seed.userId, delta: amount, reason: 'purchase' as const, idempotencyKey: key, expiresAt }
    if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
    else await postPostgresLedger(h.pool!, entry)
  }
  const debit = { userId: seed.userId, delta: -10, reason: 'generation' as const,
    refId: seed.generationId, idempotencyKey: `generation:${seed.generationId}` }
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1, debit))
  else await postPostgresLedger(h.pool!, debit)
  let original: unknown
  const db = h.d1 && new Proxy(h.d1, { get(target, property) {
    if (property === 'batch') return async (...args: Parameters<D1Database['batch']>) => {
      try { return await target.batch(...args) } catch (error) { original = error; throw error }
    }
    const value = Reflect.get(target, property)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const pool = h.pool && { async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, property) {
      if (property === 'query') return async (...args: unknown[]) => {
        try { return await Reflect.apply(target.query, target, args) } catch (error) { original = error; throw error }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  return { ...h, db, original: () => original,
    store: db ? createD1GenerationFailureStore(db) : createPostgresGenerationFailureStore(pool!) }
}
/** 尾部真实唯一约束在恢复批次、插入退款流水之后失败，证明整笔事务回滚。 */
async function tailConflict(h: Awaited<ReturnType<typeof setup>>) {
  await h.database.execute('CREATE TABLE unknown_tail(id INTEGER PRIMARY KEY)')
  await h.database.execute('INSERT INTO unknown_tail VALUES (1)')
  if (h.db) await h.database.execute(`CREATE TRIGGER unknown_tail BEFORE UPDATE OF credits ON users WHEN NEW.credits>OLD.credits
    BEGIN INSERT INTO unknown_tail VALUES (1); END`)
  else {
    await h.database.execute(`CREATE FUNCTION unknown_tail_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.credits>OLD.credits THEN INSERT INTO unknown_tail VALUES (1); END IF; RETURN NEW; END $$`)
    await h.database.execute('CREATE TRIGGER unknown_tail BEFORE UPDATE OF credits ON users FOR EACH ROW EXECUTE FUNCTION unknown_tail_failure()')
  }
}
/** 只对业务表取快照，观察状态、退款流水、原批次及分配是否完整保留。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const rows = []
  for (const table of ['users', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations'])
    rows.push(await h.database.query(`SELECT * FROM ${table} ORDER BY ${table === 'credit_allocations' ? 'ledger_key,grant_id' : 'id'}`))
  return rows
}
it('旧jobs实际入口不得将未知退款尾部UNIQUE吞成false', async () => {
  const h = await setup('d1')
  try {
    await tailConflict(h)
    const before = await snapshot(h)
    const env = { DB: h.db } as unknown as Env
    await expect(failWorkersGeneration(env, seed.generationId, 'provider_failed', 'Failed')).rejects.toBeInstanceOf(Error)
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} 仅本次退款提交后通知，截断错误并固定各退款时间，重投不再通知`, async () => {
    const h = await setup(backend)
    try {
      const notices: string[] = []
      const deps = { store: h.store, async notifyFinished(id: string) {
        expect(await h.database.first("SELECT status,refunded FROM generations WHERE id='generation'"))
          .toEqual({ status: 'failed', refunded: 1 })
        expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 20 })
        expect(await h.database.query('SELECT amount,remaining,expires_at FROM credit_grants ORDER BY amount'))
          .toEqual([{ amount: 4, remaining: 4, expires_at: '2099-01-01' }, { amount: 16, remaining: 16, expires_at: null }])
        notices.push(id)
      } }
      const code = 'c'.repeat(130), message = 'm'.repeat(1200)
      expect(await failGeneration(deps, seed.generationId, code, message)).toBe(true)
      expect(notices).toEqual([seed.generationId])
      const generation = await h.database.first<{ completed_at: string; updated_at: string; error_code: string; error_message: string }>(
        'SELECT completed_at,updated_at,error_code,error_message FROM generations')
      expect(generation).toMatchObject({ error_code: code.slice(0, 100), error_message: message.slice(0, 1000) })
      expect(generation!.updated_at).toBe(generation!.completed_at)
      expect(await h.database.query("SELECT delta,note,created_at FROM credit_ledger WHERE reason='generation_refund'"))
        .toEqual([{ delta: 10, note: code.slice(0, 100), created_at: generation!.completed_at }])
      const before = await snapshot(h)
      expect(await failGeneration(deps, seed.generationId, 'different', 'Different')).toBe(false)
      expect(await snapshot(h)).toEqual(before)
      expect(notices).toHaveLength(1)
    } finally { await h.close() }
  })

  it(`${backend} 已成功或不存在的任务返回false，不退款也不通知`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE generations SET status='succeeded'")
      let notices = 0
      const deps = { store: h.store, async notifyFinished() { notices++ } }
      const before = await snapshot(h)
      expect(await failGeneration(deps, seed.generationId, 'failed', 'Failed')).toBe(false)
      expect(await failGeneration(deps, 'missing', 'failed', 'Failed')).toBe(false)
      expect(await snapshot(h)).toEqual(before)
      expect(notices).toBe(0)
    } finally { await h.close() }
  })

  it(`${backend} 未知数据库尾错原对象传播，整笔退款回滚且不通知`, async () => {
    const h = await setup(backend)
    try {
      await tailConflict(h)
      let notices = 0
      const before = await snapshot(h)
      const error = await failGeneration({ store: h.store, async notifyFinished() { notices++ } },
        seed.generationId, 'provider_failed', 'Failed').catch((failure: unknown) => failure)
      expect(error).toBe(h.original())
      expect(error).toBeInstanceOf(Error)
      expect(error).toHaveProperty('stack', expect.any(String))
      expect(await snapshot(h)).toEqual(before)
      expect(notices).toBe(0)
    } finally { await h.close() }
  })

  it(`${backend} 通知抛出原错时退款已提交，再投不重复通知或退款`, async () => {
    const h = await setup(backend)
    try {
      const unavailable = new Error('notification unavailable')
      let notices = 0
      const deps = { store: h.store, async notifyFinished() { notices++; throw unavailable } }
      await expect(failGeneration(deps, seed.generationId, 'provider_failed', 'Failed')).rejects.toBe(unavailable)
      expect(await h.database.first("SELECT status,refunded FROM generations WHERE id='generation'"))
        .toEqual({ status: 'failed', refunded: 1 })
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 20 })
      const committed = await snapshot(h)
      expect(await failGeneration(deps, seed.generationId, 'provider_failed', 'Failed')).toBe(false)
      expect(await snapshot(h)).toEqual(committed)
      expect(notices).toBe(1)
    } finally { await h.close() }
  })
}
it('旧Env调用形式经jobs导出仍可原子退款，静默失败类型沿用默认通知规则', async () => {
  const h = await setup('d1')
  try {
    expect(await failWorkersGeneration({ DB: h.db } as unknown as Env, seed.generationId, 'enqueue_failed', 'Failed')).toBe(true)
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 20 })
    expect(await h.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'failed', refunded: 1 })
  } finally { await h.close() }
})
