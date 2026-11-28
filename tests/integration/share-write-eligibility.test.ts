import { describe, expect, it } from 'vitest'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { startShare, type ShareDependencies } from '../../src/server/shares'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2035-01-01T00:00:00.000Z', shareId = 'abcdefghijklmnop'
const jpeg = new Uint8Array([255,216,255,224,0,0])
const command = { generationId: 'generation',userId: 'owner',shareId,posterKey: 'poster',now }
const changes = [
  "UPDATE generations SET status='processing'",
  "UPDATE generations SET removed_at='removed'",
  "UPDATE generations SET expired_at='expired'",
  'UPDATE generations SET output_r2_key=NULL',
  "UPDATE generations SET output_r2_key=''",
  "UPDATE generations SET user_id='other'",
  'DELETE FROM generations',
]
/** 真实双库成功记录；这里只测分享，不伪造积分余额或产生账务变动。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
  await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
    upload_id,provider,status,output_r2_key,completed_at,created_at,updated_at)
    VALUES ('generation','owner','style','short',5,0,'upload','mock','succeeded','video','${now}','${now}','${now}')`)
  const native = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
  let original: unknown, stack: string | undefined, release: () => void = () => {}, entered: () => void = () => {}
  let gate: Promise<void> | undefined
  const objects = new Map<string,Uint8Array>(), deleted: string[] = []
  const deps: ShareDependencies = {
    store: { ...native,async saveShare(input) {
      try { return await native.saveShare(input) }
      catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } },
    poster: {
      async put(key,bytes) {
        objects.set(key,bytes)
        entered()
        await gate
      },
      async delete(key) { deleted.push(key); objects.delete(key) },
    },
    checkImage: async () => ({ allowed: true }),
  }
  return { ...h,deps,objects,deleted,error: () => ({ original,stack }),
    rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM generations'),
    pausePut() {
      gate = new Promise<void>(resolve => { release = resolve })
      return new Promise<void>(resolve => { entered = resolve })
    },
    resumePut() { release() },
  }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}分享权威写回`,() => {
  for (const change of changes) it(`实际saveShare在写回时拒绝资格变化：${change}`,async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(change)
      const before = await h.rows()
      expect(await h.deps.store.saveShare(command)).toBe(false)
      expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  for (const change of changes) it(`实际startShare暂停PUT后资格变化返回404且零写回：${change}`,async () => {
    const h = await setup(backend)
    let task: Promise<unknown> | undefined
    try {
      const row = (await h.deps.store.findOwned('generation','owner'))!
      const entered = h.pausePut()
      task = startShare(h.deps,row,jpeg).catch((error: unknown) => error)
      await Promise.race([entered,task.then(() => { throw new Error('Share returned before poster PUT') })])
      await h.database.execute(change)
      const before = await h.rows()
      h.resumePut()
      expect(await task).toMatchObject({ status: 404,code: 'not_found' })
      expect(await h.rows()).toEqual(before)
      // 资格拒绝不等于物理回收，晚到对象仍存在，避免误删同key的合法并发写入。
      expect(h.objects.get('outputs/owner/generation-share.jpg')).toEqual(jpeg)
      expect(h.deleted).toEqual([])
    } finally {
      h.resumePut()
      await task?.catch(() => {})
      await h.close()
    }
  })
  it('合法重复分享保留原链接/首次时间；空封面和绑定值保持原字段语义',async () => {
    const h = await setup(backend)
    try {
      expect(await h.deps.store.saveShare(command)).toBe(true)
      const row = (await h.deps.store.findOwned('generation','owner'))!
      expect(await startShare(h.deps,row,jpeg)).toBe(shareId)
      const repeated = (await h.deps.store.findOwned('generation','owner'))!
      expect(repeated.shared_at).toBe(now)
      expect(repeated.share_id).toBe(shareId)
      expect(repeated.share_poster_key).toBe('outputs/owner/generation-share.jpg')
      expect(await h.deps.store.saveShare({ ...command,shareId: "bound'中文",posterKey: null,now: '2036' })).toBe(true)
      expect(await h.deps.store.findShared("bound'中文")).toMatchObject({ shared_at: now,share_poster_key: null,updated_at: '2036' })
      expect(await h.deps.store.findShared("' OR 1=1--")).toBeNull()
    } finally { await h.close() }
  })
  for (const kind of ['check','unique'] as const) it(`真实${kind}错误原对象/stack上抛；封面已写不声称回滚`,async () => {
    const h = await setup(backend)
    try {
      if (kind === 'check') await h.database.execute('CREATE TABLE share_write_guard(ok INTEGER CONSTRAINT share_write_check CHECK(ok=1))')
      else {
        await h.database.execute('CREATE TABLE share_write_guard(ok INTEGER PRIMARY KEY)')
        await h.database.execute('INSERT INTO share_write_guard VALUES(0)')
      }
      if (h.d1) await h.database.execute('CREATE TRIGGER share_write_reject AFTER UPDATE ON generations BEGIN INSERT INTO share_write_guard VALUES(0); END')
      else {
        await h.database.execute('CREATE FUNCTION share_write_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO share_write_guard VALUES(0); RETURN NEW; END $$')
        await h.database.execute('CREATE TRIGGER share_write_reject AFTER UPDATE ON generations FOR EACH ROW EXECUTE FUNCTION share_write_reject()')
      }
      const before = await h.rows(), row = (await h.deps.store.findOwned('generation','owner'))!
      const error: unknown = await startShare(h.deps,row,jpeg).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(h.error().original)
      expect((error as Error).stack).toBe(h.error().stack)
      expect(error).not.toHaveProperty('status')
      expect(await h.rows()).toEqual(before)
      expect(h.objects.get('outputs/owner/generation-share.jpg')).toEqual(jpeg)
      expect(h.deleted).toEqual([])
    } finally { await h.close() }
  })
  it('两路合法同key分享保持成功，不增加失败补删或重置首次时间',async () => {
    const h = await setup(backend)
    let first: Promise<string> | undefined
    try {
      await h.deps.store.saveShare(command)
      const row = (await h.deps.store.findOwned('generation','owner'))!
      const entered = h.pausePut()
      first = startShare(h.deps,row,jpeg)
      await entered
      // 第二路不使用暂停的对象能力，但仍执行同一原生saveShare。
      const second: ShareDependencies = { ...h.deps,poster: {
        async put(key,bytes) { h.objects.set(key,bytes) },
        async delete(key) { h.deleted.push(key); h.objects.delete(key) },
      } }
      const newer = new Uint8Array([255,216,255,225])
      expect(await startShare(second,row,newer)).toBe(shareId)
      h.resumePut()
      expect(await first).toBe(shareId)
      expect(h.objects.get('outputs/owner/generation-share.jpg')).toEqual(newer)
      expect(h.deleted).toEqual([])
      expect(await h.deps.store.findShared(shareId)).toMatchObject({ shared_at: now,share_poster_key: 'outputs/owner/generation-share.jpg' })
    } finally {
      h.resumePut()
      await first?.catch(() => {})
      await h.close()
    }
  })
})
