import { expect, it } from 'vitest'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness } from './business-harness'

const now = '2026-10-27', seed = { userId: 'owner', orderId: 'order', generationId: 'generation' }
/** 独立真实PG及多上传；资金走原生入账，保留他人完整数据用于隔离比较。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.seed(seed)
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await postPostgresLedger(h.pool!, { userId: 'owner', delta: 17, reason: 'admin_adjust', idempotencyKey: 'fixture:grant' })
  for (const [id, user] of [['owner-z', 'owner'], ['owner-a', 'owner'], ['other-upload', 'other']]) {
    await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ($1,$2,$3,'image/png',8,$4)", [id, user, `uploads/${id}`, now])
  }
  await h.database.execute("UPDATE generations SET upload_id='owner-z' WHERE id='generation'")
  await h.database.execute("UPDATE generations SET upload_id='other-upload' WHERE id='other-generation'")
  await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at)
    VALUES ('owner-second','owner','style','short',5,0,'owner-a','mock',$1,$1)`, [now])
  for (const [id, user] of [['owner-session', 'owner'], ['owner-second-session', 'owner'], ['other-session', 'other']]) {
    await h.database.execute("INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ($1,$2,'2099',$3)", [id, user, now])
  }
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,
    amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
    VALUES ('canceled','owner','mock','remote','plan','month',10,100,'USD','active',1,$1,$1)`, [now])
  return { ...h, store: createPostgresAccountDeletionStore(h.pool!) }
}

/** 仅以指定连接真实pg_blocking_pids关系确认等待，不靠固定延时推断。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, waiter: number, holder: number) {
  for (let i = 0; i < 100; i++) {
    if ((await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter])).rows[0].blocked) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Expected real account/cleanup PostgreSQL lock wait')
}

/** 全表快照用于证明尾故障没有部分删除、回收或注销身份。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const result = []
  for (const table of ['users', 'uploads', 'generations', 'orders', 'subscriptions', 'sessions', 'credit_ledger', 'credit_grants', 'deleted_accounts']) {
    result.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1`))
  }
  return result
}

it('实际commit与upload→generation清理事务等待后均提交，不形成旧反向锁环', async () => {
  const h = await setup(), cleanup = await h.pool!.connect(), account = await h.pool!.connect()
  let deletion: Promise<unknown> | undefined, capture: Promise<unknown> | undefined
  try {
    const expected = await h.store.preflight('owner')
    const other = await h.database.first("SELECT * FROM users WHERE id='other'")
    const otherUpload = await h.database.first("SELECT * FROM uploads WHERE id='other-upload'")
    const otherGeneration = await h.database.first("SELECT * FROM generations WHERE id='other-generation'")
    const subscription = await h.database.query('SELECT * FROM subscriptions')
    const a = (await cleanup.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const b = (await account.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    await cleanup.query('BEGIN')
    await cleanup.query("SELECT id FROM uploads WHERE id='owner-z' FOR UPDATE")
    // 清理侧停在上传锁后；实际注销继续运行，等它真实等待本连接再请求生成锁。
    const store = createPostgresAccountDeletionStore({ connect: async () => new Proxy(account, { get(target, key) {
      if (key === 'release') return () => {}
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } }) })
    deletion = store.commit({ expected, emailHash: 'owner-hash', now }).catch((error: unknown) => error)
    await waitBlocked(h, b, a)
    capture = (async () => {
      try {
        await cleanup.query("SELECT id FROM generations WHERE user_id='owner' ORDER BY id FOR UPDATE")
        await cleanup.query("UPDATE generations SET removed_at='logical-cleanup' WHERE user_id='owner'")
        await cleanup.query("UPDATE uploads SET expired_at='logical-cleanup' WHERE id='owner-z'")
        await cleanup.query('COMMIT')
      } catch (error) {
        await cleanup.query('ROLLBACK')
        return error
      }
    })()
    const results = await Promise.all([deletion, capture])
    // 旧实现的红灯必须是真实40P01，不把其它环境/程序错误冒充锁环。
    for (const error of results) if (error !== undefined) expect(error).toMatchObject({ code: '40P01' })
    console.info('account/cleanup transaction outcomes', results.map(error => error instanceof Error ? { message: error.message, code: Reflect.get(error, 'code') } : error))
    expect(results).toEqual([undefined, undefined])
    expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending', generation: null })
    expect(await h.database.first("SELECT email,status FROM users WHERE id='owner'")).toEqual({ email: 'deleted+owner@deleted.invalid', status: 'deleted' })
    expect(await h.database.query("SELECT id FROM uploads WHERE user_id='owner'")).toEqual([])
    expect(await h.database.query("SELECT id FROM generations WHERE user_id='owner'")).toEqual([])
    expect(await h.database.query("SELECT * FROM sessions WHERE user_id='owner'")).toEqual([])
    expect(await h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='account_deleted'")).toEqual([{ delta: -17, idempotency_key: 'account_deleted:owner' }])
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([{ email_hash: 'owner-hash', deleted_at: now }])
    expect(await h.database.query('SELECT * FROM subscriptions')).toEqual(subscription)
    expect(await h.database.first("SELECT * FROM users WHERE id='other'")).toEqual(other)
    expect(await h.database.first("SELECT * FROM uploads WHERE id='other-upload'")).toEqual(otherUpload)
    expect(await h.database.first("SELECT * FROM generations WHERE id='other-generation'")).toEqual(otherGeneration)
    expect(await h.database.query("SELECT id FROM sessions WHERE user_id='other'")).toEqual([{ id: 'other-session' }])
  } finally {
    // 先结束清理持锁事务，再等待注销任务；失败也不能留下阻塞的专用连接。
    await cleanup.query('ROLLBACK')
    await capture?.catch(() => {})
    await deletion?.catch(() => {})
    cleanup.release(); account.release(); await h.close()
  }
}, 30_000)

it('预锁后未知尾部真实CHECK保原对象stack、整事务回滚且连接释放', async () => {
  const h = await setup()
  let original: unknown, stack: string | undefined, releases = 0
  try {
    await h.database.execute('CREATE TABLE deletion_tail(ok INTEGER CONSTRAINT deletion_tail_check CHECK(ok=1))')
    await h.database.execute('CREATE FUNCTION reject_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO deletion_tail VALUES(0); RETURN OLD; END $$')
    await h.database.execute('CREATE TRIGGER reject_tail BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION reject_tail()')
    const expected = await h.store.preflight('owner'), before = await snapshot(h)
    const store = createPostgresAccountDeletionStore({ async connect() {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, values?: unknown[]) => {
          try { return await target.query(sql, values) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
        }
        if (key === 'release') return (discard?: boolean) => { releases++; target.release(discard) }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } })
    const error: unknown = await store.commit({ expected, emailHash: 'owner-hash', now }).catch((error: unknown) => error)
    expect(error).toBe(original)
    expect(error).toMatchObject({ code: '23514', constraint: 'deletion_tail_check' })
    expect((error as Error).stack).toBe(stack)
    expect(stack).toBeTruthy()
    expect(releases).toBe(1)
    expect(await snapshot(h)).toEqual(before)
    expect(await h.database.first('SELECT 1 AS usable')).toEqual({ usable: 1 })
  } finally { await h.close() }
}, 30_000)
