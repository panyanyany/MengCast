import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { signedUploadUrl } from '#/server/media'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('公共媒体与诊断 HTTP 契约', () => {
  let sqlite: DatabaseSync
  let env: Env
  const get = vi.fn()
  // 真实迁移和会话入口保留数据库权限链，仅以替身隔离 R2 网络。
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
    get.mockReset().mockImplementation(async (_key: string, options: { range: Headers }) => ({
      body: new Blob([options.range.has('range') ? 'id' : 'video']).stream(), size: 5, httpEtag: '"video"',
      range: options.range.has('range') ? { offset: 1, length: 2 } : undefined,
      writeHttpMetadata(headers: Headers) { headers.set('content-type', 'video/mp4') },
    }))
    // HTTP诊断使用显式限流边界，不能依赖缺失配置放行。
    env = { DB: d1Shim(sqlite), KV: kvShim(), MEDIA: { get }, APP_ENV: 'development',
      AUTH_LIMITER: { limit: async () => ({ success: true }) },
      SITE_URL: ORIGIN, ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    await app.request(`${ORIGIN}/api/auth/dev-login`, { method: 'POST', headers: { origin: ORIGIN,
      'content-type': 'application/json' }, body: JSON.stringify({ email: 'media@example.com' }) }, env)
    sqlite.prepare(`INSERT INTO uploads (id, user_id, r2_key, content_type, size_bytes, created_at)
      SELECT 'upl', id, 'uploads/image', 'image/jpeg', 5, ? FROM users`).run(new Date().toISOString())
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })
  const request = (path: string, init?: RequestInit) => app.request(new URL(path, ORIGIN).href, init, env)

  it('上传必须有有效签名，缺失或到期记录不可读取', async () => {
    expect((await request('/media/uploads/upl')).status).toBe(403)
    expect((await request(await signedUploadUrl(env, 'upl', Date.now() - 10_000, 1))).status).toBe(403)
    expect((await request(await signedUploadUrl(env, 'missing'))).status).toBe(404)
    const url = await signedUploadUrl(env, 'upl')
    const response = await request(url)
    expect(response.status).toBe(200); expect(await response.text()).toBe('video')
    expect(response.headers.get('cache-control')).toBe('private, max-age=600')
    sqlite.prepare('UPDATE uploads SET expired_at = ?').run(new Date().toISOString())
    expect((await request(url)).status).toBe(404)
  })

  it('模板保留 Range、HEAD、缓存及缺失对象语义', async () => {
    const range = await request('/media/templates/demo.mp4', { headers: { range: 'bytes=1-2' } })
    expect(range.status).toBe(206); expect(await range.text()).toBe('id')
    expect(range.headers.get('content-range')).toBe('bytes 1-2/5')
    expect(range.headers.get('accept-ranges')).toBe('bytes')
    expect(range.headers.get('cache-control')).toBe('public, max-age=86400')
    const head = await request('/media/templates/demo.mp4', { method: 'HEAD' })
    expect(head.status).toBe(200); expect(await head.text()).toBe('')
    expect(head.headers.get('content-length')).toBe('5')
    get.mockResolvedValueOnce(null)
    expect((await request('/media/templates/missing.mp4')).status).toBe(404)
    expect((await request('/media/templates/bad%20file')).status).toBe(404)
    get.mockResolvedValueOnce({ size: 5, httpEtag: '"video"', writeHttpMetadata() {} })
    const unchanged = await request('/media/templates/demo.mp4', { headers: { 'if-none-match': '"video"' } })
    expect(unchanged.status).toBe(304); expect(await unchanged.text()).toBe('')
  })

  it('分享每次查库，封面缺失、下架和停止分享立即反映在 HTTP 状态', async () => {
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds,
      credits_cost, upload_id, status, provider, output_r2_key, share_id, created_at, updated_at)
      SELECT 'gen', id, 'default', 'short', 5, 6, 'upl', 'succeeded', 'mock', 'outputs/video',
      'abcdefghijklmnop', ?, ? FROM users`).run(now, now)
    const url = '/media/shares/abcdefghijklmnop/'
    const video = await request(`${url}video`)
    expect(video.status).toBe(200); expect(video.headers.get('x-robots-tag')).toBe('noindex')
    expect(video.headers.get('cache-control')).toBe('public, max-age=300')
    expect((await request(`${url}poster.jpg`)).status).toBe(404)
    sqlite.prepare('UPDATE generations SET removed_at = ?').run(now)
    expect((await request(`${url}video`)).status).toBe(410)
    sqlite.prepare('UPDATE generations SET share_id = NULL').run()
    expect((await request(`${url}video`)).status).toBe(404)
  })

  it('无 Origin 报告仍返回204，访问统计保留 Origin 检查并累计真实行', async () => {
    for (const path of ['/api/csp-report', '/api/client-error']) {
      expect((await request(path, { method: 'POST', body: '{}', headers: { 'content-length': '2' } })).status).toBe(204)
    }
    expect((await request('/api/t/visit', { method: 'POST' })).status).toBe(403)
    for (let n = 0; n < 2; n++) expect((await request('/api/t/visit', { method: 'POST',
      headers: { origin: ORIGIN, 'user-agent': 'Mozilla/5.0', 'content-type': 'application/json' }, body: '{}' })).status).toBe(204)
    expect(sqlite.prepare('SELECT visits FROM visit_stats').get()).toEqual({ visits: 2 })
    expect((await request('/api/health')).status).toBe(200)
  })
})
