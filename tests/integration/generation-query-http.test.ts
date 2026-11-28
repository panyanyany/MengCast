import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import { site } from '../../src/config/site'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import type { AuthenticationDependencies } from '../../src/server/auth-dependencies'
import { createGenerationRoutes } from '../../src/server/routes/generations'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'

/** 工厂 host 复用真实会话加载与 CSRF，只有对象/审核系统边界使用 fixture。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const authentication: AuthenticationDependencies = {
    sessions, signup: h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!),
    readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 30, referralRewardCredits: 0 }), adminEmails: [],
  }
  for (const id of ['owner', 'other']) {
    await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES ('${id}','${id}@example.com','2026-10-27')`)
    await sessions.create({ id: await sha256Hex(id), userId: id, expiresAt: '2090-01-01', createdAt: '2026-10-27', userAgent: null, ip: null })
  }
  await seed(h, 'gen', 'owner')
  await seed(h, 'other-gen', 'other')
  const store = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
  const deps = {
    store, poster: { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
    checkImage: vi.fn(async () => ({ allowed: true as const })),
    serveObject: vi.fn(async () => new Response('video')),
    deleteObjects: vi.fn(async () => {}), limitPosterUpload: vi.fn(async () => {}),
  }
  const host = new Hono<AppContext>()
  host.onError((error, c) => c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode))
  host.use('*', async (c, next) => {
    c.set('authentication', authentication)
    if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('origin') !== origin) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  host.route('/', createGenerationRoutes(deps))
  const env = { APP_ENV: 'development', SITE_URL: origin } as Env
  const request = (path: string, user = 'owner', method = 'GET', headers = {}, body?: Uint8Array<ArrayBuffer>) => host.request(origin + path, {
    method, headers: { origin, cookie: user ? `sid=${user}` : '', 'content-length': '0', ...headers }, body,
  }, env)
  return { ...h, deps, request }
}

/** 仅测试夹具选择参数标记，业务路由始终调用原生 store。 */
async function seed(h: Awaited<ReturnType<typeof createBusinessHarness>>, id: string, userId: string, created = '2030-01-01T00:00:00.000Z') {
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
    upload_id,provider,status,output_r2_key,share_poster_key,provider_meta,error_message,created_at,updated_at)
    VALUES (${p(1)},${p(2)},'t','d',5,7,'upload','mock','succeeded',${p(3)},${p(4)},'private','private',${p(5)},${p(6)})`,
  [id, userId, `outputs/${userId}/${id}`, `posters/${userId}/${id}`, created, created])
}

describe.each(['d1', 'postgres'] as const)('%s 生成查询实际 HTTP', (backend) => {
  it('原生列表按本人和时间分页，详情只返回公开字段', async () => {
    const h = await setup(backend)
    try {
      for (let i = 1; i < 25; i++) await seed(h, `g${i}`, 'owner', `2030-01-01T00:00:${String(i).padStart(2, '0')}.000Z`)
      const first = await (await h.request('/api/generations')).json() as { generations: { id: string }[] }
      expect(first.generations).toHaveLength(24)
      expect(first.generations[0]?.id).toBe('g24')
      const second = await (await h.request('/api/generations?page=2')).json() as { generations: { id: string }[] }
      expect(second.generations.map(row => row.id)).toEqual(['gen'])
      const detail = await (await h.request('/api/generations/gen')).json() as { generation: Record<string, unknown> }
      expect(Object.keys(detail.generation).sort()).toEqual(['id', 'templateId', 'durationId', 'durationSeconds', 'creditsCost', 'status',
        'errorCode', 'refunded', 'createdAt', 'completedAt', 'videoUrl', 'expired', 'removed', 'expiresAt', 'shareId'].sort())
      expect(JSON.stringify(first)).not.toContain('private')
      const video = await h.request('/api/generations/gen/video?download=1')
      expect(await video.text()).toBe('video')
      expect(h.deps.serveObject).toHaveBeenCalledWith('outputs/owner/gen', expect.any(Request), {
        cacheControl: 'private, max-age=3600', downloadName: `${site.brandName.replace(/\s+/g, '-').toLowerCase()}-ai-video-gen.mp4`,
      })
    } finally { await h.close() }
  })

  it('匿名 401、他人 404 与 CSRF 拒绝保留所有记录和对象', async () => {
    const h = await setup(backend)
    try {
      for (const [suffix, method] of [['', 'GET'], ['/video', 'GET'], ['', 'DELETE'], ['/share', 'POST'], ['/share', 'DELETE']]) {
        expect((await h.request('/api/generations/gen' + suffix, '', method)).status).toBe(401)
        expect((await h.request('/api/generations/gen' + suffix, 'other', method)).status).toBe(404)
      }
      expect((await h.request('/api/generations/gen', 'owner', 'DELETE', { origin: 'https://attacker.example' })).status).toBe(403)
      expect(h.deps.deleteObjects).not.toHaveBeenCalled()
      expect(h.deps.serveObject).not.toHaveBeenCalled()
      expect(await h.database.query('SELECT id FROM generations ORDER BY id')).toEqual([{ id: 'gen' }, { id: 'other-gen' }])
    } finally { await h.close() }
  })

  it.each(['queued', 'processing'])('%s 不可删除；终态删除仅涉及本人记录和对象', async (status) => {
    const h = await setup(backend)
    try {
      await h.database.execute(`UPDATE generations SET status='${status}' WHERE id='gen'`)
      expect((await h.request('/api/generations/gen', 'owner', 'DELETE')).status).toBe(409)
      expect(h.deps.deleteObjects).not.toHaveBeenCalled()
      await h.database.execute("UPDATE generations SET status='failed' WHERE id='gen'")
      expect(await (await h.request('/api/generations/gen', 'owner', 'DELETE')).json()).toEqual({ ok: true })
      expect(h.deps.deleteObjects).toHaveBeenCalledWith(['outputs/owner/gen', 'posters/owner/gen'])
      expect(await h.database.query('SELECT id FROM generations')).toEqual([{ id: 'other-gen' }])
    } finally { await h.close() }
  })

  it.each([
    ["status='processing'", 404, 'not_ready'], ["output_r2_key=NULL", 404, 'not_ready'],
    ["removed_at='2030-01-02'", 410, 'media_removed'], ["expired_at='2030-01-02'", 410, 'media_expired'],
  ] as const)('视频拒绝不可用状态：%s', async (change, status, error) => {
    const h = await setup(backend)
    try {
      await h.database.execute(`UPDATE generations SET ${change} WHERE id='gen'`)
      const response = await h.request('/api/generations/gen/video')
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual({ error })
      expect(h.deps.serveObject).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it('分享封面经过限流及审核边界，公开 JSON no-store，撤销后 missing', async () => {
    const h = await setup(backend)
    try {
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
      const response = await h.request('/api/generations/gen/share', 'owner', 'POST', { 'content-length': '4', 'content-type': 'image/jpeg' }, bytes)
      expect(response.status).toBe(200)
      const { shareId } = await response.json() as { shareId: string }
      expect(h.deps.limitPosterUpload).toHaveBeenCalledWith('owner')
      expect(h.deps.checkImage).toHaveBeenCalledOnce()
      expect(h.deps.poster.put).toHaveBeenCalledWith('outputs/owner/gen-share.jpg', bytes)
      const shared = await h.request(`/api/shares/${shareId}`, '')
      expect(shared.headers.get('cache-control')).toBe('no-store')
      const data = await shared.json() as { share: Record<string, unknown> }
      expect(data).toMatchObject({ share: { state: 'ok', id: shareId } })
      expect(Object.keys(data.share).sort()).toEqual(['state', 'id', 'videoUrl', 'posterUrl', 'durationSeconds', 'createdAt', 'expiresAt'].sort())
      expect((await h.request('/api/generations/gen/share', 'owner', 'DELETE')).status).toBe(200)
      expect(h.deps.poster.delete).toHaveBeenCalledWith('outputs/owner/gen-share.jpg')
      const stopped = await h.request(`/api/shares/${shareId}`, '')
      expect(stopped.headers.get('cache-control')).toBe('no-store')
      expect(await stopped.json()).toEqual({ share: { state: 'missing' } })
    } finally { await h.close() }
  })

  it.each(['expired', 'removed'] as const)('公开分享状态 %s 保持 no-store，不暴露任务信息', async (state) => {
    const h = await setup(backend)
    try {
      const response = await h.request('/api/generations/gen/share', 'owner', 'POST')
      const { shareId } = await response.json() as { shareId: string }
      expect(h.deps.limitPosterUpload).not.toHaveBeenCalled()
      await h.database.execute(`UPDATE generations SET ${state === 'expired' ? 'expired_at' : 'removed_at'}='2030-01-02' WHERE id='gen'`)
      const shared = await h.request(`/api/shares/${shareId}`, '')
      expect(shared.headers.get('cache-control')).toBe('no-store')
      expect(await shared.json()).toEqual({ share: { state } })
    } finally { await h.close() }
  })

  it('未知真实删除 CHECK 经错误边界返回 500，记录保留且不伪装 404', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('CREATE TABLE generation_delete_guard(ok INTEGER CONSTRAINT unknown_generation_delete CHECK(ok=1))')
      if (h.d1) {
        await h.database.execute(`CREATE TRIGGER reject_generation_delete BEFORE DELETE ON generations
          BEGIN INSERT INTO generation_delete_guard VALUES(0); END`)
      } else {
        await h.database.execute(`CREATE FUNCTION reject_generation_delete() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO generation_delete_guard VALUES(0); RETURN OLD; END; $$`)
        await h.database.execute('CREATE TRIGGER reject_generation_delete BEFORE DELETE ON generations FOR EACH ROW EXECUTE FUNCTION reject_generation_delete()')
      }
      const response = await h.request('/api/generations/gen', 'owner', 'DELETE')
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'internal_error' })
      expect(await h.database.first("SELECT id FROM generations WHERE id='gen'")).toEqual({ id: 'gen' })
      // 对象先删除的既有边界仍存在，数据库失败不能回滚外部对象操作。
      expect(h.deps.deleteObjects).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })
})
