import { expect, it } from 'vitest'
import { ledgerStatements } from '../../src/server/credits'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createBusinessHarness } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'
const seed = { userId: 'owner', orderId: 'order', generationId: 'generation' }
const failure = { generationId: seed.generationId, code: 'provider_failed', message: 'Generation failed', now: NOW }
/** 使用真实扣费分配与 SQLite batch，只有驱动边界用于故障观测和确定交错位置。 */
async function setup(allocated = true, cost = 10) {
  const h = await createBusinessHarness('d1')
  await h.seed(seed)
  await h.database.execute('UPDATE generations SET credits_cost=?', [cost])
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com',?)", [NOW])
  for (const [key, amount, expiresAt] of [['first', 4, '2035-01-02'], ['second', 16, null]] as const)
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: amount, reason: 'purchase', idempotencyKey: key, expiresAt }, NOW))
  if (allocated) await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: -cost, reason: 'generation',
    refId: seed.generationId, idempotencyKey: `generation:${seed.generationId}` }, NOW))
  let original: unknown
  let beforeWrite: (() => Promise<void>) | undefined
  let failRead = false
  const observed = new Proxy(h.d1!, { get(target, key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      const writing = statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('INSERT INTO generation_failure_guard'))
      if (!writing && failRead) throw new Error('Proof database disconnected')
      if (writing && beforeWrite) { const change = beforeWrite; beforeWrite = undefined; await change() }
      try { return await target.batch(statements) } catch (error) { original = error; throw error }
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { ...h, store: createD1GenerationFailureStore(observed), original: () => original,
    beforeWrite(change: () => Promise<void>) { beforeWrite = change }, disconnectProof() { failRead = true } }
}
/** 全快照确保原路退款失败不会遗留状态、流水或批次变化。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const result = []
  for (const table of ['users', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations'])
    result.push(await h.database.query(`SELECT * FROM ${table} ORDER BY rowid`))
  return result
}

it('失败状态与原到期批次退款原子完成，同任务并发仅一次true', async () => {
  const h = await setup()
  try {
    expect(await Promise.all([h.store.fail(failure), h.store.fail(failure)])).toEqual([true, false])
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 20 })
    expect(await h.database.query("SELECT amount,remaining,expires_at FROM credit_grants WHERE user_id='owner' ORDER BY amount"))
      .toEqual([{ amount: 4, remaining: 4, expires_at: '2035-01-02' }, { amount: 16, remaining: 16, expires_at: null }])
    expect(await h.database.query("SELECT delta,idempotency_key,created_at FROM credit_ledger WHERE reason='generation_refund'"))
      .toEqual([{ delta: 10, idempotency_key: 'generation_refund:generation', created_at: NOW }])
    expect(await h.database.first('SELECT status,refunded,error_code,error_message,completed_at FROM generations'))
      .toEqual({ status: 'failed', refunded: 1, error_code: failure.code, error_message: failure.message, completed_at: NOW })
  } finally { await h.close() }
})

it.each([0, 10])('legacy或零费用生成保留稳定流水，重复必须有完整证明：%s', async (cost) => {
  const h = await setup(false, cost)
  try {
    expect(await h.store.fail(failure)).toBe(true)
    expect(await h.store.fail(failure)).toBe(false)
    expect(await h.database.query("SELECT amount,expires_at,created_at FROM credit_grants WHERE source='generation_refund'"))
      .toEqual(cost ? [{ amount: cost, expires_at: null, created_at: NOW }] : [])
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 20 + cost })
  } finally { await h.close() }
})

it('成功或缺失任务不退款；已到期批次退款也不延长有效期', async () => {
  const h = await setup()
  try {
    expect(await h.store.fail({ ...failure, generationId: 'missing' })).toBe(false)
    await h.database.execute("UPDATE generations SET status='succeeded'")
    const before = await snapshot(h)
    expect(await h.store.fail(failure)).toBe(false)
    expect(await snapshot(h)).toEqual(before)
    await h.database.execute("UPDATE generations SET status='processing'")
    await h.database.execute("UPDATE credit_grants SET expires_at='2034-01-01' WHERE amount=4")
    expect(await h.store.fail(failure)).toBe(true)
    expect(await h.database.first('SELECT remaining,expires_at FROM credit_grants WHERE amount=4'))
      .toEqual({ remaining: 4, expires_at: '2034-01-01' })
  } finally { await h.close() }
})

it.each([
  "UPDATE credit_grants SET user_id='other' WHERE amount=4",
  "UPDATE credit_allocations SET amount=amount-1 WHERE amount=4",
  'UPDATE generations SET credits_cost=-1',
  'UPDATE generations SET credits_cost=1.5',
])('损坏费用或原扣费分配拒绝，任务及三账不变：%s', async (damage) => {
  const h = await setup()
  try {
    await h.database.execute(damage)
    const before = await snapshot(h)
    await expect(h.store.fail(failure)).rejects.toThrow('generation_failure_snapshot_guard')
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it.each([
  "UPDATE generations SET user_id='other'",
  'UPDATE generations SET credits_cost=11',
  'UPDATE generations SET refunded=1',
  "UPDATE credit_grants SET user_id='other' WHERE amount=4",
  'UPDATE credit_allocations SET amount=3 WHERE amount=4',
])('预读后改变退款身份仍在批内拒绝：%s', async (change) => {
  const h = await setup()
  let changed: unknown
  try {
    h.beforeWrite(async () => { await h.database.execute(change); changed = await snapshot(h) })
    const error = await h.store.fail(failure).catch((cause: unknown) => cause)
    expect(error).toBe(h.original())
    expect(error).toHaveProperty('message', expect.stringContaining('generation_failure_snapshot_guard'))
    expect(await snapshot(h)).toEqual(changed)
  } finally { await h.close() }
})

it('预读queued被抢占成processing仍可原子失败退款，错误字段截断', async () => {
  const h = await setup()
  try {
    h.beforeWrite(() => h.database.execute("UPDATE generations SET status='processing'").then(() => {}))
    expect(await h.store.fail({ ...failure, code: 'x'.repeat(110), message: 'm'.repeat(1100) })).toBe(true)
    expect(await h.database.first('SELECT length(error_code) AS code,length(error_message) AS message FROM generations'))
      .toEqual({ code: 100, message: 1000 })
  } finally { await h.close() }
})

it.each(['ledger', 'fallback'] as const)('预读已退款必须核对真实完成证明：%s', async (kind) => {
  const h = await setup(kind !== 'fallback')
  try {
    await h.store.fail(failure)
    await h.database.execute(kind === 'ledger'
      ? "UPDATE credit_ledger SET reason='purchase' WHERE reason='generation_refund'"
      : "UPDATE credit_grants SET created_at='2034-01-01' WHERE source='generation_refund'")
    const before = await snapshot(h)
    await expect(h.store.fail(failure)).rejects.toThrow(kind === 'ledger' ? 'ledger mismatch' : 'fallback grant mismatch')
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it.each(['guard', 'ledger'] as const)('仅精确冲突可诊断，证明数据库故障保留原提交异常：%s', async (kind) => {
  const h = await setup()
  try {
    if (kind === 'ledger') await h.database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,created_at)
      VALUES ('fake','owner',10,'generation_refund','generation','generation_refund:generation',?)`, [NOW])
    h.beforeWrite(async () => {
      if (kind === 'guard') await h.database.execute('UPDATE generations SET credits_cost=11')
      h.disconnectProof()
    })
    const error = await h.store.fail(failure).catch((cause: unknown) => cause)
    expect(error).toBe(h.original())
    expect(error).toHaveProperty('message', expect.stringContaining(kind === 'guard' ? 'generation_failure_snapshot_guard' : 'credit_ledger.idempotency_key'))
    expect(await h.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'queued', refunded: 0 })
  } finally { await h.close() }
})

it.each(['check', 'unique'] as const)('未知尾部失败原样抛出，失败状态和退款一起回滚：%s', async (kind) => {
  const h = await setup()
  try {
    if (kind === 'check') {
      await h.database.execute('CREATE TABLE unknown_tail(ok INTEGER CONSTRAINT unknown_generation_failure CHECK(ok=1))')
      await h.database.execute(`CREATE TRIGGER reject_refund BEFORE UPDATE OF credits ON users BEGIN INSERT INTO unknown_tail VALUES (0); END`)
    } else await h.database.execute(`CREATE TRIGGER reject_refund BEFORE UPDATE OF credits ON users BEGIN
      INSERT INTO users(id,email,created_at) VALUES ('duplicate','other@example.com','2035-01-01'); END`)
    const before = await snapshot(h)
    const error = await h.store.fail(failure).catch((cause: unknown) => cause)
    expect(error).toBe(h.original())
    expect(error).toHaveProperty('message', expect.stringContaining(kind === 'check' ? 'unknown_generation_failure' : 'users.email'))
    expect(error).toHaveProperty('stack', expect.any(String))
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})
