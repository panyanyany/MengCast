import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import type { GenerationCreateCommand } from '../../src/server/generations/creation-store'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { createD1UploadWriteStore } from '../../src/server/platform/database/d1-upload-write-store'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2035-01-01T00:00:00.000Z'
const command: GenerationCreateCommand = {
  id: 'generation',userId: 'owner',templateId: 'style',durationId: 'short',durationSeconds: 5,
  creditsCost: 5,uploadId: 'upload',provider: 'mock',providerMeta: null,now,dailyCap: 10,
}
/** 真实预约为pending，账务由原生入口入账；不直接修改余额或批次。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
  const upload = h.d1 ? createD1UploadWriteStore(h.d1) : createPostgresUploadWriteStore(h.pool!)
  expect(await upload.reserve({ id: 'upload',userId: 'owner',r2Key: 'uploads/owner/upload',contentType: 'image/png',sizeBytes: 8,sha256: 'hash',createdAt: now })).toBe('reserved')
  const grant: LedgerEntry = { userId: 'owner',delta: 20,reason: 'purchase',idempotencyKey: 'seed:readiness' }
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1,grant,now))
  else await postPostgresLedger(h.pool!,grant)
  let original: unknown, stack: string | undefined
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
  const store = h.d1 ? createD1GenerationCreateStore(new Proxy(h.d1,{ get(target,key) {
    if (key === 'batch') return async (...args: Parameters<D1Database['batch']>) => { try { return await target.batch(...args) } catch (error) { capture(error) } }
    const value = Reflect.get(target,key)
    return typeof value === 'function' ? value.bind(target) : value
  } })) : createPostgresGenerationCreateStore({ async connect() {
    return new Proxy(await h.pool!.connect(),{ get(target,key) {
      if (key === 'query') return async (sql: string,parameters?: unknown[]) => { try { return await target.query(sql,parameters) } catch (error) { capture(error) } }
      const value = Reflect.get(target,key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } })
  return { ...h,store,upload,error: () => ({ original,stack }) }
}
/** 核对余额、流水、批次和扣费明细，失败不能留下插入或借记。 */
async function financial(h: Awaited<ReturnType<typeof setup>>, balance: number, charged: boolean) {
  const user = await h.database.first<{ credits: number }>("SELECT credits FROM users WHERE id='owner'")
  const ledger = await h.database.query<{ delta: number }>("SELECT delta FROM credit_ledger WHERE user_id='owner'")
  const grants = await h.database.query<{ remaining: number }>("SELECT remaining FROM credit_grants WHERE user_id='owner'")
  expect(user?.credits).toBe(balance)
  expect(ledger.reduce((sum,row) => sum+row.delta,0)).toBe(balance)
  expect(grants.reduce((sum,row) => sum+row.remaining,0)).toBe(balance)
  expect(await h.database.query('SELECT ledger_key,amount FROM credit_allocations')).toEqual(charged ? [{ ledger_key: 'generation:generation',amount: 5 }] : [])
  expect(await h.database.query('SELECT id,status FROM generations')).toEqual(charged ? [{ id: command.id,status: 'queued' }] : [])
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}生成事务上传资格`,() => {
  it('实际旧创建入口必须拒绝pending且任务与三账零写',async () => {
    const h = await setup(backend)
    try {
      await expect(h.store.create(command)).rejects.toMatchObject({ status: 400,code: 'invalid_upload' })
      await financial(h,20,false)
      expect(await h.database.first('SELECT write_state FROM uploads')).toEqual({ write_state: 'pending' })
    } finally { await h.close() }
  })
  it('原生激活ready后可准入，稳定扣费键与三账一致',async () => {
    const h = await setup(backend)
    try {
      expect(await h.upload.activate({ id: 'upload',userId: 'owner' })).toBe('ready')
      expect(await h.store.create(command)).toMatchObject({ id: command.id,status: 'queued',upload_id: 'upload' })
      await financial(h,15,true)
    } finally { await h.close() }
  })
  for (const change of ["UPDATE uploads SET expired_at='expired'","UPDATE uploads SET user_id='other'","DELETE FROM uploads"])
    it(`ready预检后资格变化仍由事务拒绝：${change}`,async () => {
      const h = await setup(backend)
      try {
        await h.upload.activate({ id: 'upload',userId: 'owner' })
        expect(await h.database.first('SELECT write_state FROM uploads')).toEqual({ write_state: 'ready' })
        await h.database.execute(change)
        await expect(h.store.create(command)).rejects.toMatchObject({ status: 400,code: 'invalid_upload' })
        await financial(h,20,false)
      } finally { await h.close() }
    })
  for (const kind of ['check','unique'] as const) it(`ready实际尾${kind}原对象/stack回滚，不能当invalid_upload`,async () => {
    const h = await setup(backend)
    try {
      await h.upload.activate({ id: 'upload',userId: 'owner' })
      if (kind === 'check') await h.database.execute('CREATE TABLE readiness_guard(ok INTEGER CONSTRAINT readiness_tail CHECK(ok=1))')
      else {
        await h.database.execute('CREATE TABLE readiness_guard(ok INTEGER PRIMARY KEY)')
        await h.database.execute('INSERT INTO readiness_guard VALUES(0)')
      }
      if (h.d1) await h.database.execute('CREATE TRIGGER readiness_reject AFTER INSERT ON generations BEGIN INSERT INTO readiness_guard VALUES(0); END')
      else {
        await h.database.execute('CREATE FUNCTION readiness_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO readiness_guard VALUES(0); RETURN NEW; END $$')
        await h.database.execute('CREATE TRIGGER readiness_reject AFTER INSERT ON generations FOR EACH ROW EXECUTE FUNCTION readiness_reject()')
      }
      const error: unknown = await h.store.create(command).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(h.error().original)
      expect((error as Error).stack).toBe(h.error().stack)
      expect(error).not.toHaveProperty('status')
      await financial(h,20,false)
    } finally { await h.close() }
  })
})

/** 固定两条真实连接，屏障仅暂停驱动COMMIT/ROLLBACK，不代替数据库锁。 */
function pinned(client: PoolClient, finish?: { sql: string; reached(): void; wait: Promise<void> }) {
  let paused = false
  return new Proxy(client,{ get(target,key) {
    if (key === 'release') return () => {}
    if (key === 'query') return async (sql: string,parameters?: unknown[]) => {
      if (finish && sql === finish.sql && !paused) {
        paused = true
        finish.reached()
        await finish.wait
      }
      return target.query(sql,parameters)
    }
    const value = Reflect.get(target,key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
}
/** 确认具体PID间真实等待；业务若提前完成则立即失败，不凭计时推测串行。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, waiter: number,holder: number, task: Promise<unknown>) {
  let stop = false
  const observed = (async () => {
    for (let i=0;i<100 && !stop;i++) {
      const result = await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked',[holder,waiter])
      if (result.rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve,10))
    }
    if (!stop) throw new Error('Expected actual PostgreSQL lock wait')
  })()
  try { await Promise.race([observed,task.then(() => { throw new Error('Transaction completed before lock wait') })]) }
  finally { stop = true }
}
for (const first of ['activate','create'] as const) it(`PG真实${first}先持锁，另一入口等待后按提交序列核对ready`,async () => {
  const h = await setup('postgres'), holder = await h.pool!.connect(), waiter = await h.pool!.connect()
  let release: () => void = () => {}, reached: () => void = () => {}
  const atFinish = new Promise<void>(resolve => { reached = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let firstTask: Promise<unknown> | undefined, secondTask: Promise<unknown> | undefined
  try {
    const a = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const b = (await waiter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const firstClient = pinned(holder,{ sql: first === 'activate' ? 'COMMIT' : 'ROLLBACK',reached,wait: gate })
    if (first === 'activate') {
      firstTask = createPostgresUploadWriteStore({ connect: async () => firstClient }).activate({ id: 'upload',userId: 'owner' })
    } else {
      firstTask = createPostgresGenerationCreateStore({ connect: async () => firstClient }).create(command).catch((error: unknown) => error)
    }
    await Promise.race([atFinish,firstTask.then(() => { throw new Error('Transaction missed expected finish boundary') })])
    const secondClient = pinned(waiter)
    secondTask = first === 'activate'
      ? createPostgresGenerationCreateStore({ connect: async () => secondClient }).create(command)
      : createPostgresUploadWriteStore({ connect: async () => secondClient }).activate({ id: 'upload',userId: 'owner' })
    await waitBlocked(h,b,a,secondTask)
    release()
    if (first === 'activate') {
      expect(await firstTask).toBe('ready')
      expect(await secondTask).toMatchObject({ id: command.id,status: 'queued' })
      await financial(h,15,true)
    } else {
      expect(await firstTask).toMatchObject({ status: 400,code: 'invalid_upload' })
      expect(await secondTask).toBe('ready')
      await financial(h,20,false)
    }
    expect(await h.database.first('SELECT write_state FROM uploads')).toEqual({ write_state: 'ready' })
  } finally {
    // 先放行事务结束，再等任务释放锁，失败收尾不在锁持有期间等待另一连接。
    release()
    await firstTask?.catch(() => {})
    await secondTask?.catch(() => {})
    holder.release(); waiter.release()
    await h.close()
  }
})
