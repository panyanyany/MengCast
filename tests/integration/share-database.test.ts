import { loadShare as workersLoadShare, startShare as workersStartShare, stopShare as workersStopShare, findSharedGeneration as workersFindSharedGeneration } from '../../src/server/platform/workers-shares'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { assertShareable, findSharedGeneration, loadShare, readSharePoster, SHARE_POSTER_MAX_BYTES,
  shareHttpStatus, startShare, stopShare, type ShareDependencies } from '../../src/server/shares'
import { outputExpiresAt } from '../../src/server/retention'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { createBusinessHarness } from './business-harness'

const SHARE = 'abcdefghijklmnop'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])

/** 两端使用原生数据库；审核和对象存储仅是明确的外部边界 fixture。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
  const store = backend === 'd1' ? createD1GenerationAccessStore(h.d1!) : createPostgresGenerationAccessStore(h.pool!)
  await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='video',completed_at='2035-01-01T00:00:00.000Z'")
  await store.saveShare({ userId: 'owner', generationId: 'generation', now: '2035-01-01T00:00:00.000Z', shareId: SHARE, posterKey: null })
  const objects = new Map<string, Uint8Array>()
  const deps: ShareDependencies = { store, poster: {
    async put(key, bytes) { objects.set(key, bytes) }, async delete(key) { objects.delete(key) },
  }, checkImage: async () => ({ allowed: true }) }
  return { ...h, deps, objects }
}

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} 具体分享能力查询、重复、停止和重开，保留首次时间与保留期`, async () => {
    const h = await setup(backend)
    try {
      const row = (await findSharedGeneration(h.deps, SHARE))!
      expect(row).toMatchObject({ id: 'generation', share_id: SHARE })
      expect(await startShare(h.deps, row, JPEG)).toBe(SHARE)
      const saved = (await h.deps.store.findOwned(row.id, row.user_id))!
      expect(saved.shared_at).toBe(row.shared_at)
      const view = await loadShare(h.deps, SHARE)
      expect(view).toEqual({ state: 'ok', id: SHARE, videoUrl: `/media/shares/${SHARE}/video`,
        posterUrl: `/media/shares/${SHARE}/poster.jpg`, durationSeconds: 5,
        createdAt: row.completed_at, expiresAt: outputExpiresAt(row.completed_at) })
      expect(shareHttpStatus(view)).toBe(200)
      expect(h.objects.get(saved.share_poster_key!)).toEqual(JPEG)
      await stopShare(h.deps, saved)
      expect(h.objects.size).toBe(0)
      expect(await loadShare(h.deps, SHARE)).toEqual({ state: 'missing' })
      const stopped = (await h.deps.store.findOwned(row.id, row.user_id))!
      expect(stopped).toMatchObject({ share_id: null, shared_at: null, share_poster_key: null })
      const reopened = await startShare(h.deps, stopped, null)
      expect(reopened).toMatch(/^[A-Za-z0-9_-]{16}$/)
      expect(reopened).not.toBe(SHARE)
      expect(await loadShare(h.deps, SHARE)).toEqual({ state: 'missing' })
      expect(await loadShare(h.deps, reopened)).toMatchObject({ state: 'ok', posterUrl: null })
    } finally { await h.close() }
  })

  it(`${backend} 下架、到期、未完成、缺失与非法链接保留404/410语义`, async () => {
    const h = await setup(backend)
    try {
      expect(await findSharedGeneration(h.deps, '../invalid')).toBeNull()
      expect(shareHttpStatus(await loadShare(h.deps, 'missingmissing12'))).toBe(404)
      for (const [sql, state, code] of [
        ["UPDATE generations SET removed_at='2035-01-02'", 'removed', 'media_removed'],
        ["UPDATE generations SET removed_at=NULL,expired_at='2035-01-02'", 'expired', 'media_expired'],
        ["UPDATE generations SET expired_at=NULL,status='processing'", 'expired', 'not_ready'],
      ]) {
        await h.database.execute(sql)
        expect(await loadShare(h.deps, SHARE)).toEqual({ state })
        expect(shareHttpStatus(await loadShare(h.deps, SHARE))).toBe(410)
        const row = (await h.deps.store.findOwned('generation', 'owner'))!
        await expect(startShare(h.deps, row, JPEG)).rejects.toMatchObject({ code })
      }
      expect(h.objects.size).toBe(0)
    } finally { await h.close() }
  })

  it(`${backend} 外人或已删除任务修改明确失败，不冒称分享成功`, async () => {
    const h = await setup(backend)
    try {
      const row = (await findSharedGeneration(h.deps, SHARE))!
      await expect(startShare(h.deps, { ...row, user_id: 'stranger' }, null)).rejects.toMatchObject({ status: 404 })
      await expect(stopShare(h.deps, { ...row, user_id: 'stranger' })).rejects.toMatchObject({ status: 404 })
      expect(await loadShare(h.deps, SHARE)).toMatchObject({ state: 'ok' })
      await h.database.execute('DELETE FROM generations')
      await expect(startShare(h.deps, row, null)).rejects.toMatchObject({ status: 404 })
      await expect(stopShare(h.deps, row)).rejects.toMatchObject({ status: 404 })
    } finally { await h.close() }
  })

  it(`${backend} 审核拒绝或故障不写封面与数据库`, async () => {
    const h = await setup(backend)
    try {
      const before = await h.database.query('SELECT * FROM generations')
      h.deps.checkImage = async input => {
        expect(input).toEqual({ bytes: JPEG, contentType: 'image/jpeg', mockOutcome: 'reject' })
        return { allowed: false, reason: 'fixture-reject' }
      }
      const request = () => new Request('http://localhost', { method: 'POST', body: JPEG,
        headers: { 'content-length': String(JPEG.length), 'x-mock-moderation': 'reject' } })
      await expect(readSharePoster(h.deps, request())).rejects.toMatchObject({ status: 422, code: 'share_rejected' })
      const failure = new Error('Moderation disconnected')
      h.deps.checkImage = async () => { throw failure }
      await expect(readSharePoster(h.deps, request())).rejects.toBe(failure)
      expect(await h.database.query('SELECT * FROM generations')).toEqual(before)
      expect(h.objects.size).toBe(0)
    } finally { await h.close() }
  })

  it(`${backend} 媒体先写删后数据库，数据库失败保留原错误且不宣称媒体回滚`, async () => {
    const h = await setup(backend)
    try {
      const row = (await findSharedGeneration(h.deps, SHARE))!
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER reject_share BEFORE UPDATE ON generations
        BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_share'); END`)
      else await h.database.execute("ALTER TABLE generations ADD CONSTRAINT unknown_share CHECK (updated_at='2035-01-01T00:00:00.000Z') NOT VALID")
      const originalSave = h.deps.store.saveShare
      const originalRevoke = h.deps.store.revokeShare
      let original: unknown
      h.deps.store.saveShare = async c => { try { return await originalSave(c) } catch (error) { original = error; throw error } }
      h.deps.store.revokeShare = async c => { try { return await originalRevoke(c) } catch (error) { original = error; throw error } }
      const error = await startShare(h.deps, row, JPEG).catch((cause: unknown) => cause)
      expect(error).toBe(original)
      expect(error).toHaveProperty('stack', expect.any(String))
      expect(h.objects.get('outputs/owner/generation-share.jpg')).toEqual(JPEG)
      expect(await h.deps.store.findOwned(row.id, row.user_id)).toEqual(row)
      const stopped = await stopShare(h.deps, { ...row, share_poster_key: 'outputs/owner/generation-share.jpg' }).catch((cause: unknown) => cause)
      expect(stopped).toBe(original)
      expect(h.objects.size).toBe(0)
      expect(await h.deps.store.findOwned(row.id, row.user_id)).toEqual(row)
    } finally { await h.close() }
  })
}

it('封面检查真实字节、声明和实际长度；站点关闭时链接不可访问', async () => {
  const h = await setup('d1')
  const enabled = site.share.enabled
  try {
    const request = (body: Uint8Array<ArrayBuffer>, length?: string) => new Request('http://localhost', {
      method: 'POST', body, headers: length === undefined ? {} : { 'content-length': length },
    })
    expect(await readSharePoster(h.deps, new Request('http://localhost'))).toBeNull()
    expect(await readSharePoster(h.deps, request(JPEG, '0'))).toBeNull()
    expect(await readSharePoster(h.deps, request(JPEG, String(JPEG.length)))).toEqual(JPEG)
    for (const [body, length, status] of [
      [JPEG, undefined, 411], [JPEG, 'invalid', 411],
      [JPEG, String(SHARE_POSTER_MAX_BYTES + 1), 413],
      [new Uint8Array(SHARE_POSTER_MAX_BYTES + 1), '1', 413],
      [new Uint8Array([1, 2, 3]), '3', 415],
    ] as const) await expect(readSharePoster(h.deps, request(body, length))).rejects.toMatchObject({ status })
    const row = (await findSharedGeneration(h.deps, SHARE))!
    Object.defineProperty(site.share, 'enabled', { value: false, configurable: true })
    expect(await loadShare(h.deps, SHARE)).toEqual({ state: 'missing' })
    expect(() => assertShareable(row)).toThrow('not_found')
  } finally { Object.defineProperty(site.share, 'enabled', { value: enabled, configurable: true }); await h.close() }
})

it('Env兼容默认D1查询与封面存储，外部存储故障不写数据库', async () => {
  const h = await setup('d1')
  try {
    const row = (await findSharedGeneration(h.deps, SHARE))!
    const env = { DB: h.d1!, MODERATION_PROVIDER: 'none', MEDIA: {
      async put(key: string, bytes: Uint8Array, options: unknown) {
        expect(options).toEqual({ httpMetadata: { contentType: 'image/jpeg' } })
        h.objects.set(key, bytes)
      }, async delete(key: string) { h.objects.delete(key) },
    } } as unknown as Env
    expect(await workersLoadShare(env, SHARE)).toMatchObject({ state: 'ok' })
    expect(await workersStartShare(env, row, JPEG)).toBe(SHARE)
    const saved = (await workersFindSharedGeneration(env, SHARE))!
    await workersStopShare(env, saved)
    expect(h.objects.size).toBe(0)
    const before = await h.database.query('SELECT * FROM generations')
    const failure = new Error('Object storage disconnected')
    h.deps.poster.put = async () => { throw failure }
    h.deps.poster.delete = async () => { throw failure }
    await expect(startShare(h.deps, row, JPEG)).rejects.toBe(failure)
    await expect(stopShare(h.deps, saved)).rejects.toBe(failure)
    expect(await h.database.query('SELECT * FROM generations')).toEqual(before)
  } finally { await h.close() }
})
