import { expect, it } from 'vitest'
import type { Pool } from 'pg'
import type { GenerationCreateCommand } from '../../src/server/generations/creation-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'
/** 全部准入、日界线与批次到期使用同一命令时刻。 */
function command(id = 'new', userId = 'owner'): GenerationCreateCommand {
  return { id,userId,templateId:'cinematic',durationId:'short',durationSeconds:5,creditsCost:5,
    uploadId:`upload:${userId}`,provider:'mock',providerMeta:'{"mockOutcome":"hang"}',now:NOW,dailyCap:10 }
}
/** 两个真实账户与原生积分批次；代理仅观测驱动抛出的原始对象。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  for (const user of ['owner','other']) {
    await h.pool!.query('INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)', [user,`${user}@example.com`,NOW])
    await h.pool!.query(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
      VALUES ($1,$2,$3,'image/png',4,$4)`, [`upload:${user}`,user,`uploads/${user}/image`,NOW])
    await postPostgresLedger(h.pool!, { userId:user,delta:20,reason:'purchase',idempotencyKey:`seed:${user}` })
  }
  let original: unknown
  let originalStack: string | undefined
  const observed = new Proxy(h.pool!, { get(target,key) {
    if (key === 'connect') return async () => new Proxy(await target.connect(), { get(client,property) {
      const value = Reflect.get(client,property)
      if (property === 'query') return async (...args: unknown[]) => {
        try { return await Reflect.apply(value,client,args) } catch (error) {
          original = error
          originalStack = error instanceof Error ? error.stack : undefined
          throw error
        }
      }
      return typeof value === 'function' ? value.bind(client) : value
    } })
    const value = Reflect.get(target,key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { ...h,store:createPostgresGenerationCreateStore(observed),original:() => original,originalStack:() => originalStack }
}
/** 比较任务及三账全部内容，拒绝路径不能残留任何中间写入。 */
async function snapshot(pool: Pool) {
  const data = []
  for (const table of ['users','uploads','generations','credit_ledger','credit_grants','credit_allocations'])
    data.push((await pool.query(`SELECT * FROM ${table} ORDER BY to_jsonb(${table})::text`)).rows)
  return data
}
/** 构造额度历史，不伪造扣费；全站日计数仍包含失败任务。 */
async function existing(pool: Pool, id: string, status = 'queued', now = NOW) {
  await pool.query(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
    upload_id,provider,status,created_at,updated_at) VALUES ($1,'owner','style','short',5,0,'upload:owner','mock',$2,$3,$3)`, [id,status,now])
}

it('queued任务、稳定扣费及分配同事务，重复任务不重复扣费', async () => {
  const h = await setup()
  try {
    expect(await h.store.create(command())).toMatchObject({ id:'new',status:'queued',user_id:'owner',template_id:'cinematic',
      duration_seconds:5,credits_cost:5,provider_meta:'{"mockOutcome":"hang"}',created_at:NOW,updated_at:NOW })
    expect((await h.pool!.query("SELECT credits FROM users WHERE id='owner'")).rows).toEqual([{ credits:15 }])
    expect((await h.pool!.query("SELECT delta,reason,ref_id,idempotency_key,created_at FROM credit_ledger WHERE reason='generation'")).rows)
      .toEqual([{ delta:-5,reason:'generation',ref_id:'new',idempotency_key:'generation:new',created_at:NOW }])
    expect((await h.pool!.query('SELECT ledger_key,amount FROM credit_allocations')).rows).toEqual([{ ledger_key:'generation:new',amount:5 }])
    const before = await snapshot(h.pool!)
    await expect(h.store.create(command())).rejects.toMatchObject({ code:'23505',constraint:'generations_pkey' })
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

it.each(['active','daily'] as const)('真实独立连接争最后额度：%s', async (kind) => {
  const h = await setup()
  try {
    await existing(h.pool!, 'one', kind === 'active' ? 'queued' : 'failed')
    if (kind === 'active') await existing(h.pool!, 'two', 'processing')
    const results = await Promise.allSettled(['owner',kind === 'active' ? 'owner' : 'other'].map((user,index) =>
      h.store.create({ ...command(`new:${index}`,user),dailyCap:kind === 'daily' ? 2 : 10 })))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason:{ status:429,
      code:kind === 'daily' ? 'daily_limit' : 'too_many_active_jobs' } })
    expect((await h.pool!.query("SELECT COUNT(*)::integer AS n FROM generations WHERE id LIKE 'new:%'")).rows).toEqual([{ n:1 }])
    expect((await h.pool!.query('SELECT amount FROM credit_allocations')).rows).toEqual([{ amount:5 }])
    expect((await h.pool!.query("SELECT SUM(credits)::integer AS n FROM users")).rows).toEqual([{ n:35 }])
    expect((await h.pool!.query("SELECT delta FROM credit_ledger WHERE reason='generation'")).rows).toEqual([{ delta:-5 }])
  } finally { await h.close() }
})

/** 直接观察另一连接的锁等待；请求若提前完成则失败，不用固定 sleep 猜测执行位置。 */
async function blocked(pool: Pool, pid: number, pending: Promise<unknown>) {
  let stop = false
  const observe = (async () => {
    const deadline = Date.now() + 3000
    while (!stop && Date.now() < deadline) {
      const result = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])
      if (result.rowCount) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('未观察到真实锁等待')
  })()
  try { await Promise.race([observe,pending.then(() => { throw new Error('请求未等待锁便已结束') })]) }
  finally { stop = true }
}

it.each([
  ['account',"UPDATE users SET status='deleted' WHERE id='owner'",403,'account_disabled'],
  ['account',"UPDATE users SET status='banned' WHERE id='owner'",403,'account_disabled'],
  ['upload',"UPDATE uploads SET user_id='other' WHERE id='upload:owner'",400,'invalid_upload'],
  ['upload',"UPDATE uploads SET expired_at='2034-12-31' WHERE id='upload:owner'",400,'invalid_upload'],
] as const)('锁等待后重读资格：%s / %s', async (kind,change,status,code) => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await blocker.query('BEGIN')
    await blocker.query(kind === 'account' ? "SELECT id FROM users WHERE id='owner' FOR UPDATE" : "SELECT id FROM uploads WHERE id='upload:owner' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.create(command()).then((row) => ({ row }), (error: unknown) => ({ error }))
    await blocked(h.pool!,pid,pending)
    await blocker.query(change)
    await blocker.query('COMMIT')
    expect(await pending).toMatchObject({ error:{ status,code } })
    expect((await h.pool!.query('SELECT COUNT(*)::integer AS n FROM generations')).rows).toEqual([{ n:0 }])
    expect((await h.pool!.query("SELECT credits FROM users WHERE id='owner'")).rows).toEqual([{ credits:20 }])
    expect((await h.pool!.query('SELECT COUNT(*)::integer AS n FROM credit_allocations')).rows).toEqual([{ n:0 }])
    expect((await h.pool!.query("SELECT COUNT(*)::integer AS n FROM credit_ledger WHERE reason='generation'")).rows).toEqual([{ n:0 }])
  } finally {
    await blocker.query('ROLLBACK')
    if (pending) await pending
    blocker.release()
    await h.close()
  }
}, 10000)

it.each([
  { patch:{ userId:'missing' },status:403,code:'account_disabled' },
  { patch:{ uploadId:'missing' },status:400,code:'invalid_upload' },
  { patch:{ creditsCost:21 },status:402,code:'insufficient_credits' },
])('明确资格或余额失败不留中间数据：$code', async ({ patch,status,code }) => {
  const h = await setup()
  try {
    const before = await snapshot(h.pool!)
    await expect(h.store.create({ ...command(),...patch })).rejects.toMatchObject({ status,code })
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})

it('UTC午夜不计昨日，零cap不限制全站计数，零cap请求也取得日锁', async () => {
  const h = await setup(), blocker = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await existing(h.pool!, 'yesterday','failed','2034-12-31T23:59:59.999Z')
    await h.store.create({ ...command('first'),dailyCap:1 })
    await blocker.query('BEGIN')
    await blocker.query("SELECT pg_advisory_xact_lock($1,$2)", [0x47454e43,Math.floor(Date.parse(NOW) / 86400_000)])
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.create({ ...command('unlimited','other'),dailyCap:0 })
    await blocked(h.pool!,pid,pending)
    await blocker.query('COMMIT')
    expect(await pending).toMatchObject({ id:'unlimited',created_at:NOW })
  } finally {
    await blocker.query('ROLLBACK')
    if (pending) await pending
    blocker.release()
    await h.close()
  }
}, 10000)

it.each(['exact','after'] as const)('批次到期按命令now判断：%s', async (boundary) => {
  const h = await setup()
  try {
    await h.pool!.query("UPDATE credit_grants SET expires_at=$1 WHERE user_id='owner'", [boundary === 'exact' ? NOW : '2035-01-01T00:00:00.001Z'])
    const before = await snapshot(h.pool!)
    if (boundary === 'exact') {
      await expect(h.store.create(command())).rejects.toMatchObject({ status:402,code:'insufficient_credits' })
      expect(await snapshot(h.pool!)).toEqual(before)
    } else expect(await h.store.create(command())).toMatchObject({ id:'new',created_at:NOW })
  } finally { await h.close() }
})

it.each(['check','unique'] as const)('未知尾部约束原对象和堆栈保留，任务及三账回滚：%s', async (kind) => {
  const h = await setup()
  try {
    if (kind === 'check') await h.pool!.query('ALTER TABLE users ADD CONSTRAINT unknown_generation_tail CHECK(credits>=20)')
    else {
      await h.pool!.query("UPDATE users SET credits=15 WHERE id='other'")
      await h.pool!.query('CREATE UNIQUE INDEX unknown_generation_tail ON users(credits)')
    }
    const before = await snapshot(h.pool!)
    const failure = await h.store.create(command()).catch((error: unknown) => error)
    expect(failure).toBe(h.original())
    expect(failure).toMatchObject({ code:kind === 'check' ? '23514' : '23505',constraint:'unknown_generation_tail' })
    expect(h.originalStack()).toEqual(expect.any(String))
    expect(failure).toHaveProperty('stack',h.originalStack())
    expect(await snapshot(h.pool!)).toEqual(before)
  } finally { await h.close() }
})
