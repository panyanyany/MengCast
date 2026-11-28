import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { afterEach, expect, it, vi } from 'vitest'
import { handleVideoJob } from '../../src/server/jobs'
import * as video from '../../src/server/video'
import * as notifications from '../../src/server/notifications'
import { createD1GenerationCompletionStore, createPostgresGenerationCompletionStore } from '../../src/server/platform/database/generation-completion-store'
import type { GenerationCompletionCommand } from '../../src/server/generations/completion-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const key = 'outputs/owner/generation.mp4', now = '2035-01-01T00:00:00.000Z'
afterEach(() => vi.restoreAllMocks())
/** 实际轮询和真实数据库，外部服务商/对象为受控能力；不代表真实S3或完整PG job宿主。 */
async function setup(backend: BusinessBackend = 'd1') {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
  await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
    upload_id,provider,status,provider_request_id,created_at,updated_at)
    VALUES ('generation','owner','style','short',5,0,'upload','mock','processing','provider-job','${now}','${now}')`)
  const objects = new Map<string,Uint8Array>(), deletes: string[] = []
  let afterPut: (() => Promise<void>) | undefined
  let puts = 0
  let putError: Error | undefined, deleteError: Error | undefined
  let gate: Promise<void> | undefined, release: () => void = () => {}, entered: () => void = () => {}
  const env = { APP_ENV: 'development',DB: h.d1,KV: h.kv,SITE_URL: 'http://localhost',MEDIA: {
    async get() { return { arrayBuffer: async () => new Uint8Array([1,2,3]).buffer } },
    async put(outputKey: string,bytes: Uint8Array) {
      if (putError) throw putError
      objects.set(outputKey,bytes)
      entered()
      if (++puts === 1) await gate
      await afterPut?.()
    },
    async delete(outputKey: string) { if (deleteError) throw deleteError; deletes.push(outputKey); objects.delete(outputKey) },
  } } as unknown as Env
  vi.spyOn(video,'getVideoProvider').mockReturnValue({ id: 'mock',submit: async () => { throw new Error('Unexpected submit') },
    status: async () => ({ state: 'completed',output: { r2Key: 'source' },costCents: 7 }),costCents: () => 9 })
  const notify = vi.spyOn(notifications,'notifyGenerationFinished')
  return { ...h,env,objects,deletes,notify,rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM generations'),
    pausePut() {
      gate = new Promise<void>(resolve => { release = resolve })
      return new Promise<void>(resolve => { entered = resolve })
    },
    resume() { release() },
    afterPut(callback: () => Promise<void>) { afterPut = callback },
    failPut(error: Error) { putError = error },
    failDelete(error: Error) { deleteError = error },
  }
}
for (const field of ['removed_at','expired_at'] as const) it(`旧实际handleVideoJob在PUT后${field}变化不能成功写回或通知`,async () => {
  const h = await setup()
  let task: Promise<void> | undefined
  try {
    const entered = h.pausePut()
    task = handleVideoJob(h.env,{ kind: 'poll',generationId: 'generation' })
    await Promise.race([entered,task.then(() => { throw new Error('Poll missed PUT boundary') })])
    await h.database.execute(`UPDATE generations SET ${field}='blocked'`)
    h.resume(); await task
    expect((await h.rows())[0]).toMatchObject({ status: 'processing',[field]: 'blocked',output_r2_key: null,provider_cost_cents: 7,completed_at: null,updated_at: now })
    expect(h.deletes).toEqual([key]); expect(h.objects.size).toBe(0)
    expect(h.notify).not.toHaveBeenCalled()
  } finally { h.resume(); await task?.catch(() => {}); await h.close() }
})

const completion: GenerationCompletionCommand = { generationId: 'generation',userId: 'owner',outputKey: key,costCents: 7,now: '2036' }
for (const backend of ['d1','postgres'] as const) {
  it(`${backend}原生完成并发仅一胜出，固定字段/成本/时间同写；重复不覆盖`,async () => {
    const h = await setup(backend)
    try {
      const store = h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!)
      expect((await Promise.all([store.complete(completion),store.complete(completion)])).sort()).toEqual([false,true])
      expect((await h.rows())[0]).toMatchObject({ status: 'succeeded',output_r2_key: key,provider_cost_cents: 7,completed_at: '2036',updated_at: '2036' })
      const before = await h.rows()
      expect(await store.complete({ ...completion,costCents: 99,now: 'later' })).toBe(false)
      expect(await store.hasValidOutput(completion)).toBe(true)
      await store.recordCostIfMissing({ ...completion,costCents: 99 })
      expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  it(`${backend}owner/processing/removed/expired权威条件与成本仅补空值`,async () => {
    const h = await setup(backend)
    try {
      const store = h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!)
      for (const sql of ["UPDATE generations SET user_id='other'","UPDATE generations SET status='failed'","UPDATE generations SET removed_at='removed'","UPDATE generations SET expired_at='expired'"]) {
        await h.database.execute(sql)
        const before = await h.rows()
        expect(await store.complete(completion)).toBe(false)
        expect(await store.hasValidOutput(completion)).toBe(false)
        expect(await h.rows()).toEqual(before)
        await h.database.execute("UPDATE generations SET user_id='owner',status='processing',removed_at=NULL,expired_at=NULL")
      }
      await store.recordCostIfMissing({ ...completion,userId: 'other' })
      expect((await h.rows())[0]?.provider_cost_cents).toBeNull()
      await store.recordCostIfMissing(completion)
      expect((await h.rows())[0]).toMatchObject({ provider_cost_cents: 7,status: 'processing',updated_at: now,completed_at: null })
    } finally { await h.close() }
  })
  it(`${backend}仅当前同owner合法succeeded且same key可保留输出`,async () => {
    const h = await setup(backend)
    try {
      const store = h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!)
      await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/generation.mp4'")
      expect(await store.hasValidOutput(completion)).toBe(true)
      expect(await store.hasValidOutput({ ...completion,userId: 'other' })).toBe(false)
      expect(await store.hasValidOutput({ ...completion,outputKey: "x' OR 1=1--" })).toBe(false)
      for (const sql of ["UPDATE generations SET removed_at='removed'","UPDATE generations SET expired_at='expired'","UPDATE generations SET status='processing'","UPDATE generations SET output_r2_key='different'"]) {
        await h.database.execute(sql)
        expect(await store.hasValidOutput(completion)).toBe(false)
        await h.database.execute("UPDATE generations SET removed_at=NULL,expired_at=NULL,status='succeeded',output_r2_key='outputs/owner/generation.mp4'")
      }
    } finally { await h.close() }
  })
}

/** 只包真实驱动的执行边界以观测原异常，不注入或替换数据库行为。 */
function observedStore(h: Awaited<ReturnType<typeof setup>>) {
  let original: unknown, stack: string | undefined
  const capture = (error: unknown): never => { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
  function statement(source: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(source,{ get(target,name) {
      const value = Reflect.get(target,name)
      if (name === 'bind') return (...args: unknown[]) => statement(Reflect.apply(value,target,args))
      if (name === 'run' || name === 'first') return async (...args: unknown[]) => {
        try { return await Reflect.apply(value,target,args) } catch (error) { capture(error) }
      }
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }
  const store = h.d1 ? createD1GenerationCompletionStore(new Proxy(h.d1,{ get(target,name) {
    if (name === 'prepare') return (sql: string) => statement(target.prepare(sql))
    const value = Reflect.get(target,name)
    return typeof value === 'function' ? value.bind(target) : value
  } })) : createPostgresGenerationCompletionStore({ async query(sql,parameters) {
    try { return await h.pool!.query(sql,parameters) } catch (error) { return capture(error) }
  } })
  return { store,error: () => ({ original,stack }) }
}
for (const backend of ['d1','postgres'] as const) for (const operation of ['complete','hasValidOutput','recordCostIfMissing'] as const)
  it(`${backend} ${operation}真实数据库故障原对象/stack不吞`,async () => {
    const h = await setup(backend)
    try {
      const o = observedStore(h), before = await h.rows()
      if (operation === 'hasValidOutput') await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      else {
        await h.database.execute('CREATE TABLE completion_guard(ok INTEGER CONSTRAINT completion_tail CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER completion_reject AFTER UPDATE ON generations BEGIN INSERT INTO completion_guard VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION completion_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO completion_guard VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER completion_reject AFTER UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION completion_reject()')
        }
      }
      const error: unknown = await o.store[operation](completion).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(o.error().original)
      expect((error as Error).stack).toBe(o.error().stack)
      if (operation === 'hasValidOutput') await h.database.execute('ALTER TABLE unavailable_generations RENAME TO generations')
      expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
for (const [change,keep] of [
  ["status='succeeded',output_r2_key='outputs/owner/generation.mp4'",true],
  ["status='succeeded',output_r2_key='different'",false],
  ["status='succeeded',output_r2_key='outputs/owner/generation.mp4',removed_at='removed'",false],
  ["status='succeeded',output_r2_key='outputs/owner/generation.mp4',expired_at='expired'",false],
  ["status='failed'",false],
] as const) it(`实际poll CAS败者仅合法同key可保留：${change}`,async () => {
  const h = await setup()
  let task: Promise<void> | undefined
  try {
    const entered = h.pausePut(); task = handleVideoJob(h.env,{ kind: 'poll',generationId: 'generation' })
    await entered
    await h.database.execute(`UPDATE generations SET ${change}`)
    h.resume(); await task
    expect(h.objects.has(key)).toBe(keep)
    expect(h.deletes).toEqual(keep ? [] : [key])
    // 同请求实际成本在后处理前登记，合法完成赢家成本缺失时也应补齐。
    expect((await h.rows())[0]?.provider_cost_cents).toBe(7)
    expect(h.notify).not.toHaveBeenCalled()
  } finally { h.resume(); await task?.catch(() => {}); await h.close() }
})
it('实际poll两路合法同key完成仅赢家通知，败者不删成片或覆盖已记成本',async () => {
  const h = await setup()
  let first: Promise<void> | undefined
  try {
    const entered = h.pausePut(); first = handleVideoJob(h.env,{ kind: 'poll',generationId: 'generation' })
    await entered
    await handleVideoJob(h.env,{ kind: 'poll',generationId: 'generation' })
    h.resume(); await first
    expect(h.objects.has(key)).toBe(true); expect(h.deletes).toEqual([])
    expect((await h.rows())[0]).toMatchObject({ status: 'succeeded',output_r2_key: key,provider_cost_cents: 7 })
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(await h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_succeeded',status: 'skipped' }])
  } finally { h.resume(); await first?.catch(() => {}); await h.close() }
})

for (const operation of ['put','delete'] as const) it(`实际poll对象${operation}原错误不覆盖或伪称完成`,async () => {
  const h = await setup(), error = new Error(`object ${operation} unavailable`)
  try {
    if (operation === 'put') h.failPut(error)
    else {
      h.failDelete(error)
      h.afterPut(async () => { await h.database.execute("UPDATE generations SET status='failed'") })
    }
    await expect(handleVideoJob(h.env,{ kind: 'poll',generationId: 'generation' })).rejects.toBe(error)
    expect((await h.rows())[0]).toMatchObject({ output_r2_key: null,provider_cost_cents: operation === 'put' ? null : 7,completed_at: null })
    expect(h.notify).not.toHaveBeenCalled()
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}expectedRequest在实际UPDATE拒绝旧结果，当前请求只完成一次`, async () => {
    const h = await setup(backend)
    try {
      const store = h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!)
      await h.database.execute("UPDATE generations SET provider_request_id='new-request'")
      const before = await completionSnapshot(h)
      const stale = { ...completion, expectedRequestId: 'provider-job' }
      expect(await store.complete(stale)).toBe(false)
      await store.recordCostIfMissing(stale)
      expect(await completionSnapshot(h)).toEqual(before)
      const current = { ...completion, expectedRequestId: 'new-request' }
      expect(await store.complete(current)).toBe(true)
      expect(await store.complete(current)).toBe(false)
      // 旧请求没有删除同key合法赢家的授权。
      expect(await store.hasValidOutput(stale)).toBe(true)
      expect((await h.rows())[0]).toMatchObject({ status: 'succeeded', provider_request_id: 'new-request', provider_cost_cents: 7 })
    } finally { await h.close() }
  })
  it(`${backend}空expectedRequest拒绝且无写入，省略仍兼容`, async () => {
    const h = await setup(backend)
    try {
      const store = h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!)
      const before = await completionSnapshot(h)
      await expect(store.complete({ ...completion, expectedRequestId: '' })).rejects.toThrow('Invalid expected generation request')
      await expect(store.recordCostIfMissing({ ...completion, expectedRequestId: '' })).rejects.toThrow('Invalid expected generation request')
      expect(await completionSnapshot(h)).toEqual(before)
      expect(await store.complete(completion)).toBe(true)
    } finally { await h.close() }
  })
}

/** 提交责任表也纳入条件拒绝的完整零写证明。 */
async function completionSnapshot(h: Awaited<ReturnType<typeof setup>>) {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
