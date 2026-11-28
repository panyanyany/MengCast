import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { signedUploadUrl, verifyUploadSignature } from '../../src/server/media'
import { serveR2Object } from '../../src/server/platform/workers-media'
import { createMediaRoutes } from '../../src/server/routes/media'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { findSharedGeneration, type ShareDependencies } from '../../src/server/shares'
import type { AppContext } from '../../src/server/types'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const SHARE = 'abcdefghijklmnop'
const PATH = `/media/shares/${SHARE}/`
// 只给现有签名函数配置密钥与环境；这里没有PG数据库或伪D1对象。
const signing = { APP_ENV: 'development', SESSION_SECRET: 'media-test-secret-0123456789abcdef', SITE_URL: 'http://localhost' } as Env
/** 对象响应fixture经原serveR2Object处理，不冒充真实R2/S3联调。 */
function objectFixture() {
  const keys: string[] = []
  const bucket = { async get(key: string, options: { range: Headers; onlyIf: Headers }) {
    keys.push(key)
    if (key.includes('missing')) return null
    const metadata = { size: 5, httpEtag: '"video"', writeHttpMetadata(headers: Headers) { headers.set('content-type', 'video/mp4') } }
    if (options.onlyIf.get('if-none-match') === '"video"') return metadata
    const ranged = options.range.get('range') === 'bytes=1-2'
    return { ...metadata, body: new Response(ranged ? 'id' : 'video').body!, range: ranged ? { offset: 1, length: 2 } : undefined }
  } } as unknown as R2Bucket
  return { keys, serve: (key: string, request: Request, options: { cacheControl: string }) => serveR2Object(bucket, key, request, options) }
}
/** 查询与权限状态使用真实双库，媒体和审核只隔离网络边界。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
  await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
    VALUES ('upload','owner','uploads/owner/image','image/jpeg',5,'2035-01-01')`)
  await h.database.execute(`UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/video',
    share_id='${SHARE}' WHERE id='generation'`)
  const store = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
  const shares: ShareDependencies = { store, poster: { async put() {}, async delete() {} }, checkImage: async () => ({ allowed: true }) }
  const objects = objectFixture()
  let original: unknown
  let caught: unknown
  const app = new Hono<AppContext>()
  app.onError((error, c) => { caught = error; return c.text('Internal error', 500) })
  app.route('/', createMediaRoutes({ store,
    async findShared(id) {
      try { return await findSharedGeneration(shares, id) } catch (error) { original = error; throw error }
    },
    verifyUpload: (id, exp, sig) => verifyUploadSignature(signing, id, exp, sig),
    serveObject: objects.serve,
  }))
  return { ...h, store, objects, original: () => original, caught: () => caught,
    request: (path: string, init?: RequestInit) => app.request(new URL(path, 'http://localhost').href, init) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 媒体HTTP`, () => {
  it('无会话的有效分享保留Range、HEAD、ETag及缓存和noindex', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(`${PATH}video`, { headers: { range: 'bytes=1-2' } })
      expect(response.status).toBe(206)
      expect(await response.text()).toBe('id')
      expect(response.headers.get('content-range')).toBe('bytes 1-2/5')
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(response.headers.get('cache-control')).toBe('public, max-age=300')
      expect(response.headers.get('x-robots-tag')).toBe('noindex')
      const head = await h.request(`${PATH}video`, { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')
      expect(head.headers.get('content-length')).toBe('5')
      const unchanged = await h.request(`${PATH}video`, { headers: { 'if-none-match': '"video"' } })
      expect(unchanged.status).toBe(304)
      expect(await unchanged.text()).toBe('')
      expect(unchanged.headers.get('etag')).toBe('"video"')
      expect(h.objects.keys).toEqual(Array(3).fill('outputs/owner/video'))
    } finally { await h.close() }
  })

  it('每次真实查库，缺封面、下架、到期、未就绪和停止分享立即失效', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request(`${PATH}poster.jpg`)).status).toBe(404)
      for (const change of ["removed_at='2035-01-01'", "removed_at=NULL,expired_at='2035-01-01'",
        "expired_at=NULL,status='processing'", "status='succeeded',output_r2_key=NULL"]) {
        await h.database.execute(`UPDATE generations SET ${change} WHERE id='generation'`)
        const response = await h.request(`${PATH}video`)
        expect(response.status).toBe(410)
        expect(response.headers.get('x-robots-tag')).toBe('noindex')
      }
      await h.store.revokeShare({ userId: 'owner', generationId: 'generation', now: '2035-01-01' })
      expect((await h.request(`${PATH}video`)).status).toBe(404)
      expect((await h.request('/media/shares/xxxxxxxxxxxxxxxx/video')).status).toBe(404)
      expect((await h.request('/media/shares/invalid/video')).status).toBe(404)
      expect(h.objects.keys).toEqual([])
    } finally { await h.close() }
  })

  it('签名上传缺失、篡改、过期均拒绝，数据库过期及缺失为404', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('/media/uploads/upload')).status).toBe(403)
      const url = await signedUploadUrl(signing, 'upload')
      expect((await h.request(`${url}bad`)).status).toBe(403)
      expect((await h.request(await signedUploadUrl(signing, 'upload', Date.now() - 10000, 1))).status).toBe(403)
      expect((await h.request(await signedUploadUrl(signing, 'missing'))).status).toBe(404)
      const response = await h.request(url)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('video')
      expect(response.headers.get('cache-control')).toBe('private, max-age=600')
      await h.database.execute("UPDATE uploads SET expired_at='2035-01-01' WHERE id='upload'")
      expect((await h.request(url)).status).toBe(404)
      expect(h.objects.keys).toEqual(['uploads/owner/image'])
    } finally { await h.close() }
  })

  it('模板路径检查与缺失对象语义保留', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('/media/templates/bad%20file')).status).toBe(404)
      expect(h.objects.keys).toEqual([])
      const response = await h.request('/media/templates/demo.mp4')
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400')
      expect((await h.request('/media/templates/missing.mp4')).status).toBe(404)
    } finally { await h.close() }
  })

  it('关闭分享沿用共用策略，真实数据库故障保持500及原错误', async () => {
    const h = await setup(backend)
    const enabled = site.share.enabled
    try {
      Object.defineProperty(site.share, 'enabled', { value: false, configurable: true })
      expect((await h.request(`${PATH}video`)).status).toBe(404)
      Object.defineProperty(site.share, 'enabled', { value: enabled, configurable: true })
      await h.database.execute('ALTER TABLE generations RENAME TO unavailable_generations')
      expect((await h.request(`${PATH}video`)).status).toBe(500)
      expect(h.original()).toBeInstanceOf(Error)
      expect(h.caught()).toBe(h.original())
      expect((h.caught() as Error).stack).toBe((h.original() as Error).stack)
      expect(h.objects.keys).toEqual([])
    } finally { Object.defineProperty(site.share, 'enabled', { value: enabled, configurable: true }); await h.close() }
  })
})
