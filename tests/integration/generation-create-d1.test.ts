import { expect, it } from 'vitest'
import { ledgerStatements } from '../../src/server/credits'
import type { GenerationCreateCommand } from '../../src/server/generations/creation-store'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'
import { createBusinessHarness } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'
/** 命令不读取环境；重复提交保持任务身份而不重新产生扣费键。 */
function command(id = 'new', userId = 'owner'): GenerationCreateCommand {
  return { id, userId, templateId: 'cinematic', durationId: 'short', durationSeconds: 5,
    creditsCost: 5, uploadId: `upload:${userId}`, provider: 'mock', providerMeta: '{"mockOutcome":"hang"}', now: NOW, dailyCap: 10 }
}
/** 真 SQLite/D1 批次运行；只在驱动边界观测错误，不替换领域行为。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  for (const user of ['owner', 'other']) {
    await h.database.execute('INSERT INTO users(id,email,created_at) VALUES (?,?,?)', [user, `${user}@example.com`, NOW])
    await h.database.execute('INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES (?,?,?,?,?,?)',
      [`upload:${user}`, user, `uploads/${user}/image`, 'image/png', 4, NOW])
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: user, delta: 20, reason: 'purchase', idempotencyKey: `seed:${user}` }, NOW))
  }
  let original: unknown
  let beforeBatch: (() => Promise<void>) | undefined
  const db = new Proxy(h.d1!, { get(target, property) {
    if (property === 'batch') return async (...args: Parameters<D1Database['batch']>) => {
      const change = beforeBatch
      beforeBatch = undefined
      if (change) await change()
      try { return await target.batch(...args) } catch (error) { original = error; throw error }
    }
    const value = Reflect.get(target, property)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { ...h, store: createD1GenerationCreateStore(db), original: () => original,
    beforeBatch(change: () => Promise<void>) { beforeBatch = change } }
}
it('queued任务与稳定扣费、分配及余额同批提交，并返回同批任务行', async () => {
  const h = await setup()
  try {
    const row = await h.store.create(command())
    expect(row).toMatchObject({ id: 'new', user_id: 'owner', template_id: 'cinematic', duration_seconds: 5,
      credits_cost: 5, upload_id: 'upload:owner', provider: 'mock', provider_meta: '{"mockOutcome":"hang"}', status: 'queued', created_at: NOW, updated_at: NOW })
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 15 })
    expect(await h.database.query("SELECT delta,reason,ref_id,idempotency_key,created_at FROM credit_ledger WHERE reason='generation'"))
      .toEqual([{ delta: -5, reason: 'generation', ref_id: 'new', idempotency_key: 'generation:new', created_at: NOW }])
    expect(await h.database.query("SELECT ledger_key,amount FROM credit_allocations")).toEqual([{ ledger_key: 'generation:new', amount: 5 }])
    expect(await h.database.first("SELECT SUM(remaining) AS remaining FROM credit_grants WHERE user_id='owner'")).toEqual({ remaining: 15 })
  } finally { await h.close() }
})

/** 容量历史样本不产生扣费，独立验证已有任务状态和UTC日计数。 */
async function existing(h: Awaited<ReturnType<typeof setup>>, id: string, user = 'owner', status = 'queued', now = NOW) {
  await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
    upload_id,status,provider,created_at,updated_at) VALUES (?,?, 'style','short',5,0,?,?,?,?,?)`,
  [id, user, `upload:${user}`, status, 'mock', now, now])
}
/** 所有权、任务和三账一起比较，未知尾部故障不能残留任何中间写入。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const rows = []
  for (const table of ['users', 'uploads', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations'])
    rows.push(await h.database.query(`SELECT * FROM ${table} ORDER BY rowid`))
  return rows
}

it('两个请求争第三活跃槽，只创建一项且仅扣一次', async () => {
  const h = await setup()
  try {
    await existing(h, 'one')
    await existing(h, 'two', 'owner', 'processing')
    const results = await Promise.allSettled([h.store.create(command('three')), h.store.create(command('four'))])
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((row) => row.status === 'rejected')).toMatchObject({ reason: { status: 429, code: 'too_many_active_jobs' } })
    expect(await h.database.first('SELECT COUNT(*) AS n FROM generations')).toEqual({ n: 3 })
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 15 })
    expect(await h.database.query('SELECT amount FROM credit_allocations')).toEqual([{ amount: 5 }])
  } finally { await h.close() }
})

it('不同账户争全站最后日额，失败请求的任务、扣费和分配一并回滚', async () => {
  const h = await setup()
  try {
    await existing(h, 'earlier', 'owner', 'failed')
    const results = await Promise.allSettled(['owner', 'other'].map((user) => h.store.create({ ...command(`new:${user}`, user), dailyCap: 2 })))
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((row) => row.status === 'rejected')).toMatchObject({ reason: { status: 429, code: 'daily_limit' } })
    expect(await h.database.first('SELECT COUNT(*) AS n FROM generations')).toEqual({ n: 2 })
    expect(await h.database.first('SELECT SUM(credits) AS total FROM users')).toEqual({ total: 35 })
    expect(await h.database.query('SELECT amount FROM credit_allocations')).toEqual([{ amount: 5 }])
  } finally { await h.close() }
})

it.each([
  ["UPDATE users SET status='deleted' WHERE id='owner'", 403, 'account_disabled'],
  ["UPDATE users SET status='banned' WHERE id='owner'", 403, 'account_disabled'],
  ["UPDATE uploads SET user_id='other' WHERE id='upload:owner'", 400, 'invalid_upload'],
  ["UPDATE uploads SET expired_at='2035-01-01' WHERE id='upload:owner'", 400, 'invalid_upload'],
  ["DELETE FROM uploads WHERE id='upload:owner'", 400, 'invalid_upload'],
] as const)('命令准备后资格变化仍批内拒绝：%s', async (change, status, code) => {
  const h = await setup()
  try {
    let before: unknown
    h.beforeBatch(async () => { await h.database.execute(change); before = await snapshot(h) })
    await expect(h.store.create(command())).rejects.toMatchObject({ status, code })
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it.each(['active', 'daily'] as const)('命令准备后%s计数变化，准入失败优先于余额不足', async (kind) => {
  const h = await setup()
  try {
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: -20, reason: 'admin_adjust', idempotencyKey: 'empty' }, NOW))
    let before: unknown
    h.beforeBatch(async () => {
      for (let i = 0; i < 3; i++) await existing(h, `changed:${i}`, kind === 'active' ? 'owner' : 'other', kind === 'active' ? 'queued' : 'failed')
      before = await snapshot(h)
    })
    await expect(h.store.create({ ...command(), dailyCap: 3 })).rejects.toMatchObject({ status: 429, code: kind === 'active' ? 'too_many_active_jobs' : 'daily_limit' })
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it('UTC午夜排除昨日任务，零日限不限制但保留活跃上限', async () => {
  const h = await setup()
  try {
    await existing(h, 'yesterday', 'owner', 'succeeded', '2034-12-31T23:59:59.999Z')
    await h.store.create({ ...command(), dailyCap: 1 })
    await h.store.create({ ...command('unlimited'), dailyCap: 0 })
    expect(await h.database.first('SELECT COUNT(*) AS n FROM generations')).toEqual({ n: 3 })
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 10 })
  } finally { await h.close() }
})

it('固定命令时刻排除恰到期批次，只使用晚1ms批次并同步到期流水', async () => {
  const h = await setup()
  try {
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: -20, reason: 'admin_adjust', idempotencyKey: 'empty' }, NOW))
    for (const [key, expiry] of [['at', NOW], ['later', '2035-01-01T00:00:00.001Z']]) await h.d1!.batch(ledgerStatements(h.d1!,
      { userId: 'owner', delta: 5, reason: 'purchase', refId: key, idempotencyKey: key, expiresAt: expiry }, NOW))
    await h.store.create(command())
    expect(await h.database.query(`SELECT g.ref_id,a.amount FROM credit_allocations a JOIN credit_grants g ON g.id=a.grant_id
      WHERE a.ledger_key='generation:new'`)).toEqual([{ ref_id: 'later', amount: 5 }])
    expect(await h.database.query("SELECT delta,created_at FROM credit_ledger WHERE reason='expire'"))
      .toEqual([{ delta: -5, created_at: NOW }])
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 0 })
  } finally { await h.close() }
})

it('余额不足402不创建任务，也不留下分配', async () => {
  const h = await setup()
  try {
    const before = await snapshot(h)
    await expect(h.store.create({ ...command(), creditsCost: 21 })).rejects.toMatchObject({ status: 402, code: 'insufficient_credits' })
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it.each(['CHECK', 'UNIQUE'] as const)('真实账务尾部未知%s约束保留原对象和堆栈并回滚', async (kind) => {
  const h = await setup()
  try {
    await h.database.execute('CREATE TABLE unknown_tail(id INTEGER PRIMARY KEY,ok INTEGER CONSTRAINT unknown_tail_guard CHECK(ok=1))')
    if (kind === 'UNIQUE') await h.database.execute('INSERT INTO unknown_tail VALUES (1,1)')
    await h.database.execute(`CREATE TRIGGER unknown_tail BEFORE UPDATE OF credits ON users WHEN NEW.credits<OLD.credits
      BEGIN INSERT INTO unknown_tail VALUES (1,${kind === 'CHECK' ? 0 : 1}); END`)
    const before = await snapshot(h)
    const error = await h.store.create(command()).catch((failure: unknown) => failure)
    expect(error).toBe(h.original())
    expect(error).toBeInstanceOf(Error)
    expect(error).toHaveProperty('stack', expect.any(String))
    expect(error).not.toHaveProperty('status')
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it('重复任务主键原错且不会再次扣费，不将未知冲突当幂等成功', async () => {
  const h = await setup()
  try {
    await h.store.create(command())
    const before = await snapshot(h)
    const error = await h.store.create(command()).catch((failure: unknown) => failure)
    expect(error).toBe(h.original())
    expect(error).toHaveProperty('message', expect.stringContaining('UNIQUE constraint failed: generations.id'))
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it('余额仅在命令时刻恰到期时402，任务和同批过期处理全部回滚', async () => {
  const h = await setup()
  try {
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: -20, reason: 'admin_adjust', idempotencyKey: 'empty' }, NOW))
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: 'owner', delta: 5, reason: 'purchase', idempotencyKey: 'expired', expiresAt: NOW }, NOW))
    const before = await snapshot(h)
    await expect(h.store.create(command())).rejects.toMatchObject({ status: 402, code: 'insufficient_credits' })
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})

it('物理删除账户导致真实外键失败，保留原错而不泛化为资格冲突', async () => {
  const h = await setup()
  try {
    let before: unknown
    h.beforeBatch(async () => { await h.database.execute("DELETE FROM users WHERE id='owner'"); before = await snapshot(h) })
    const error = await h.store.create(command()).catch((failure: unknown) => failure)
    expect(error).toBe(h.original())
    expect(error).toHaveProperty('message', expect.stringContaining('FOREIGN KEY constraint failed'))
    expect(error).not.toHaveProperty('status')
    expect(await snapshot(h)).toEqual(before)
  } finally { await h.close() }
})
