import { describe, expect, it } from 'vitest'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'
const LATER = '2035-01-02T00:00:00.000Z'
const owner = { userId: 'owner', generationId: 'owner-generation', now: NOW }
/** 真实双库建两位用户，外部对象存储和审核不在本叶范围。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  for (const id of ['owner', 'other']) {
    await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
      VALUES ('upload-${id}','${id}','uploads/${id}/image','image/jpeg',12,'${NOW}')`)
  }
  const store = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
  return { ...h, store }
}
/** 仅分享成功场景准备真实成片，保留列表等场景原queued夹具。 */
async function prepareShareable(h: Awaited<ReturnType<typeof setup>>) {
  await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/video.mp4' WHERE id='owner-generation'")
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 生成访问`, () => {
  it('列表分页和详情仅返回本人，原生行字段及上传定位不丢失', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,
        credits_cost,upload_id,provider,created_at,updated_at)
        VALUES ('new','owner','style','long',10,20,'upload-owner','mock','${NOW}','${NOW}')`)
      const first = await h.store.listOwned('owner', 1, 0)
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({ id: 'new', user_id: 'owner', duration_seconds: 10,
        credits_cost: 20, refunded: 0, share_id: null, expired_at: null })
      expect((await h.store.listOwned('owner', 1, 1)).map(row => row.id)).toEqual(['owner-generation'])
      expect(await h.store.listOwned('owner', 1, 2)).toEqual([])
      expect(await h.store.findOwned('other-generation', 'owner')).toBeNull()
      expect(await h.store.findOwned('missing', 'owner')).toBeNull()
      expect(await h.store.findOwned('new', 'owner')).toEqual(first[0])
      expect(await h.store.findUpload('upload-owner')).toMatchObject({ id: 'upload-owner', user_id: 'owner',
        r2_key: 'uploads/owner/image', size_bytes: 12, expired_at: null })
      expect(await h.store.findUpload('missing')).toBeNull()
    } finally { await h.close() }
  })

  it('首次分享时间保留，撤销清空字段，重开使用新的链接及时间', async () => {
    const h = await setup(backend)
    try {
      await prepareShareable(h)
      expect(await h.store.saveShare({ ...owner, shareId: 'first', posterKey: 'poster-one' })).toBe(true)
      expect(await h.store.saveShare({ ...owner, now: LATER, shareId: 'first', posterKey: 'poster-two' })).toBe(true)
      expect(await h.store.findShared('first')).toMatchObject({ id: owner.generationId,
        share_poster_key: 'poster-two', shared_at: NOW, updated_at: LATER })
      expect(await h.store.revokeShare({ ...owner, now: LATER })).toBe(true)
      expect(await h.store.findShared('first')).toBeNull()
      expect(await h.store.findOwned(owner.generationId, owner.userId)).toMatchObject({
        share_id: null, share_poster_key: null, shared_at: null, updated_at: LATER })
      expect(await h.store.saveShare({ ...owner, now: LATER, shareId: 'second', posterKey: null })).toBe(true)
      expect(await h.store.findShared('second')).toMatchObject({ shared_at: LATER, share_poster_key: null })
    } finally { await h.close() }
  })

  it('所有修改在数据库限定归属，陌生人和缺失记录不能修改或删除', async () => {
    const h = await setup(backend)
    try {
      const before = await h.store.findOwned(owner.generationId, 'owner')
      const stranger = { ...owner, userId: 'other' }
      for (const command of [stranger, { ...owner, generationId: 'missing' }]) {
        expect(await h.store.saveShare({ ...command, shareId: 'stolen', posterKey: 'stolen' })).toBe(false)
        expect(await h.store.revokeShare(command)).toBe(false)
        expect(await h.store.deleteOwned(command)).toBe(false)
      }
      expect(await h.store.findOwned(owner.generationId, 'owner')).toEqual(before)
      expect(await h.store.deleteOwned(owner)).toBe(true)
      expect(await h.store.findOwned(owner.generationId, 'owner')).toBeNull()
      expect(await h.store.findOwned('other-generation', 'other')).not.toBeNull()
      expect(await h.store.findUpload('upload-owner')).not.toBeNull()
    } finally { await h.close() }
  })

  it('不把过期下架行隐藏为缺失，策略留给共用业务判断', async () => {
    const h = await setup(backend)
    try {
      await prepareShareable(h)
      await h.store.saveShare({ ...owner, shareId: 'expired', posterKey: null })
      await h.database.execute(`UPDATE generations SET expired_at='${NOW}',removed_at='${LATER}' WHERE id='owner-generation'`)
      expect(await h.store.findShared('expired')).toMatchObject({ expired_at: NOW, removed_at: LATER })
    } finally { await h.close() }
  })

  it('真实未知CHECK保留驱动原对象和堆栈，失败写入不留下分享字段', async () => {
    const h = await setup(backend)
    try {
      await prepareShareable(h)
      await h.database.execute('CREATE TABLE unknown_tail(ok INTEGER CONSTRAINT unknown_share_tail CHECK(ok=1))')
      if (h.d1) {
        await h.database.execute(`CREATE TRIGGER unknown_share_tail BEFORE UPDATE OF share_id ON generations
          BEGIN INSERT INTO unknown_tail VALUES (0); END`)
      } else {
        await h.database.execute(`CREATE FUNCTION reject_share_tail() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO unknown_tail VALUES (0); RETURN NEW; END $$`)
        await h.database.execute(`CREATE TRIGGER unknown_share_tail BEFORE UPDATE OF share_id ON generations
          FOR EACH ROW EXECUTE FUNCTION reject_share_tail()`)
      }
      let original: unknown
      // 代理只观测原生驱动抛出的对象；约束故障由数据库真实执行产生。
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'run') return async () => {
            try { return await target.run() } catch (error) { original = error; throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1GenerationAccessStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })) : createPostgresGenerationAccessStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } })
      const before = await h.store.findOwned(owner.generationId, 'owner')
      let caught: unknown
      try { await store.saveShare({ ...owner, shareId: 'rejected', posterKey: 'poster' }) } catch (error) { caught = error }
      expect(original).toBeInstanceOf(Error)
      expect(caught).toBe(original)
      expect((caught as Error).stack).toBe((original as Error).stack)
      expect((caught as Error).message).toContain('unknown_share_tail')
      expect(await h.store.findOwned(owner.generationId, 'owner')).toEqual(before)
      expect(await h.database.query('SELECT * FROM unknown_tail')).toEqual([])
    } finally { await h.close() }
  })

})
