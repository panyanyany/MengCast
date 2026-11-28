import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { createUploadRoutes } from '../../src/server/routes/generation-create'
import { generationCreateRoutes } from '../../src/server/platform/workers-generation-create-routes'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1UploadWriteStore } from '../../src/server/platform/database/d1-upload-write-store'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import type { UploadDependencies } from '../../src/server/uploads'
import { site } from '../../src/config/site'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost', png = new Uint8Array([137,80,78,71,13,10,26,10])
/** 真实会话宿主；受控对象存储只证明写入时序，不代表真实R2/S3联调。 */
async function setup(backend: BusinessBackend, workers = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  await sessions.create({ id: await sha256Hex('owner'),userId: 'owner',expiresAt: '2099',createdAt: '2026',userAgent: null,ip: null })
  const objects = new Map<string,Uint8Array>(), atPut: unknown[] = []
  const events: string[] = []
  let afterPut: (() => Promise<void>) | undefined, caught: unknown, original: unknown
  let limitError: Error | undefined, moderationError: Error | undefined, allowed = true
  let releasePut: (() => void) | undefined, putEntered: (() => void) | undefined
  let putGate: Promise<void> | undefined
  const host = new Hono<AppContext>()
  host.onError((error,c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },(error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*',async (c,next) => {
    c.set('authentication',{ sessions,signup,adminEmails: [],readLoginSettings: async () => ({ signupBonusCredits: 0,signupBonusValidDays: 0,referralRewardCredits: 0 }) })
    c.set('user',await loadSessionUser(c)); await next()
  })
  const put = async (key: string,bytes: Uint8Array) => {
    events.push('put')
    atPut.push(await h.database.query('SELECT user_id,write_state FROM uploads'))
    objects.set(key,bytes)
    putEntered?.()
    await putGate
    await afterPut?.()
  }
  const native = h.d1 ? createD1UploadWriteStore(h.d1) : createPostgresUploadWriteStore(h.pool!)
  const deps: UploadDependencies = {
    store: {
      isBlocked: hash => native.isBlocked(hash),
      reserve: command => native.reserve(command),
      async activate(command) {
        try { return await native.activate(command) } catch (error) { original = error; throw error }
      },
    },
    async limit(key) { events.push(`limit:${key}`); if (limitError) throw limitError },
    async checkImage(input) { events.push(`moderate:${input.mockOutcome}`); if (moderationError) throw moderationError; return allowed ? { allowed: true } : { allowed: false,reason: 'controlled_reject' } },
    objects: { put,async delete(key) { events.push('delete'); objects.delete(key) } },
  }
  host.route('/',workers ? generationCreateRoutes : createUploadRoutes<AppContext>(deps))
  const env = { APP_ENV: 'development',DB: h.d1,MODERATION_PROVIDER: 'mock',UPLOAD_LIMITER: { async limit() { return { success: true } } },MEDIA: { put,async delete(key: string) { objects.delete(key) } } }
  const request = async (options: { user?: string; length?: string | null; bytes?: Uint8Array; file?: boolean; mock?: string; path?: string } = {}) => {
    const form = new FormData()
    if (options.file !== false) form.set('file',new Blob([new Uint8Array(options.bytes ?? png)],{ type: 'text/plain' }),'image.png')
    form.set('userId','forged'); form.set('mockOutcome',options.mock ?? 'ok')
    const headers = new Headers({ cookie: `${workers && env.APP_ENV === 'production' ? '__Host-sid' : 'sid'}=${options.user ?? 'owner'}` })
    if (options.length !== null) headers.set('content-length',options.length ?? '512')
    return host.request(origin+(options.path ?? '/api/uploads'),{ method: 'POST',headers,body: form },(workers ? env : {}) as unknown as Env)
  }
  return { ...h,request,objects,atPut,events,env,error: () => ({ caught,original }),
    failLimit: (error: Error) => { limitError = error },
    failModeration: (error?: Error) => { moderationError = error; allowed = false },
    pausePut() { putGate = new Promise<void>(resolve => { releasePut = resolve }); return new Promise<void>(resolve => { putEntered = resolve }) },
    resumePut() { releasePut?.() },afterPut: (callback: () => Promise<void>) => { afterPut = callback } }
}
it('旧默认HTTP必须在PUT前已有pending预约，成功才ready',async () => {
  const h = await setup('d1',true)
  try {
    expect((await h.request()).status).toBe(201)
    expect(h.atPut).toEqual([[{ user_id: 'owner',write_state: 'pending' }]])
    expect(await h.database.query('SELECT write_state FROM uploads')).toEqual([{ write_state: 'ready' }])
  } finally { await h.close() }
})
it('旧默认HTTP在PUT后账户失效不能返回成功，保留pending并补删对象',async () => {
  const h = await setup('d1',true)
  try {
    h.afterPut(async () => { await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'") })
    expect((await h.request()).status).toBe(403)
    expect(await h.database.query('SELECT write_state FROM uploads')).toEqual([{ write_state: 'pending' }])
    expect(h.objects.size).toBe(0)
  } finally { await h.close() }
})

for (const backend of ['d1','postgres'] as const) describe(`${backend}原生上传HTTP`,() => {
  it('真实会话201与原响应；可信owner不取表单，写入期间pending，独立生成POST404',async () => {
    const h = await setup(backend)
    try {
      const response = await h.request(), body = await response.json() as { upload: { id: string; contentType: string; size: number } }
      expect(response.status).toBe(201)
      expect(body).toEqual({ upload: { id: expect.stringMatching(/^upl_/),contentType: 'image/png',size: 8 } })
      expect(h.atPut).toEqual([[{ user_id: 'owner',write_state: 'pending' }]])
      expect(await h.database.query('SELECT id,user_id,write_state,size_bytes FROM uploads')).toEqual([{ id: body.upload.id,user_id: 'owner',write_state: 'ready',size_bytes: 8 }])
      expect(h.objects.size).toBe(1)
      expect((await h.request({ path: '/api/generations' })).status).toBe(404)
    } finally { await h.close() }
  })
  it('认证先于限流、解析与审核；注销会话即时失效',async () => {
    const h = await setup(backend)
    try {
      expect((await h.request({ user: '',length: null })).status).toBe(401)
      await h.database.execute('DELETE FROM sessions')
      expect((await h.request()).status).toBe(401)
      expect(h.events).toEqual([]); expect(h.objects.size).toBe(0)
      expect(await h.database.query('SELECT id FROM uploads')).toEqual([])
    } finally { await h.close() }
  })
  it('原长度/大小/缺文件/真实格式规则拒绝且零写',async () => {
    const h = await setup(backend)
    try {
      for (const [options,status,code] of [
        [{ length: null },411,'length_required'],[{ length: 'bad' },411,'length_required'],
        [{ length: String(site.upload.maxBytes+65537) },413,'file_too_large'],
        [{ file: false },400,'missing_file'],[{ bytes: new Uint8Array(site.upload.maxBytes+1) },413,'file_too_large'],
        [{ bytes: new Uint8Array([1,2,3]) },415,'unsupported_file_type'],
      ] as const) {
        const response = await h.request(options)
        expect(response.status).toBe(status); expect(await response.json()).toEqual({ error: code })
      }
      expect(h.events).toEqual(Array(6).fill('limit:owner'))
      expect(await h.database.query('SELECT id FROM uploads')).toEqual([]); expect(h.objects.size).toBe(0)
    } finally { await h.close() }
  })
  it('限流原错误/未知故障及审核拒绝/未知故障不伪成功',async () => {
    const h = await setup(backend), moderation = await setup(backend)
    try {
      for (const error of [new ApiError(429,'rate_limited'),new Error('limiter unavailable')]) {
        h.failLimit(error); expect((await h.request()).status).toBe(error instanceof ApiError ? 429 : 500)
        expect(h.error().caught).toBe(error)
      }
      moderation.failModeration()
      expect((await moderation.request({ mock: 'reject' })).status).toBe(422)
      const error = new Error('moderation unavailable'); moderation.failModeration(error)
      expect((await moderation.request()).status).toBe(500); expect(moderation.error().caught).toBe(error)
      expect(h.objects.size+moderation.objects.size).toBe(0)
      expect(await moderation.database.query('SELECT id FROM uploads')).toEqual([])
    } finally { await h.close(); await moderation.close() }
  })
  it('PUT暂停期间pending；恢复后封禁账户拒绝激活，补删但保留元数据',async () => {
    const h = await setup(backend)
    let task: Promise<Response> | undefined
    try {
      const entered = h.pausePut(); task = h.request()
      await Promise.race([entered,task.then(() => { throw new Error('HTTP returned before object PUT') })])
      expect(await h.database.query('SELECT write_state FROM uploads')).toEqual([{ write_state: 'pending' }])
      expect(h.objects.size).toBe(1)
      await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      h.resumePut(); expect((await task).status).toBe(403)
      expect(await h.database.query('SELECT write_state FROM uploads')).toEqual([{ write_state: 'pending' }])
      expect(h.objects.size).toBe(0)
    } finally { h.resumePut(); await task?.catch(() => {}); await h.close() }
  })
  it('真实激活CHECK原错误/stack到HTTP500，预约不回滚为不存在',async () => {
    const h = await setup(backend)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE upload_http_guard(ok INTEGER CONSTRAINT upload_http_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER upload_http_reject BEFORE UPDATE ON uploads BEGIN INSERT INTO upload_http_guard(ok) VALUES(0); END')
      }
      else await h.database.execute("ALTER TABLE uploads ADD CONSTRAINT upload_http_check CHECK(write_state<>'ready')")
      expect((await h.request()).status).toBe(500)
      expect(h.error().caught).toBe(h.error().original)
      expect(h.error().caught).toBeInstanceOf(Error)
      expect((h.error().caught as Error).stack).toBe((h.error().original as Error).stack)
      expect(await h.database.query('SELECT write_state FROM uploads')).toEqual([{ write_state: 'pending' }])
      expect(h.objects.size).toBe(0)
    } finally { await h.close() }
  })
})

it('默认Workers保留生成POST；mock只在本地生效，生产在有效会话后拒绝审核配置',async () => {
  const h = await setup('d1',true)
  try {
    expect((await h.request({ path: '/api/generations',user: '' })).status).toBe(401)
    expect((await h.request({ mock: 'reject' })).status).toBe(422)
    h.env.APP_ENV = 'production'
    const response = await h.request()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'moderation_not_configured' })
    expect(await h.database.query('SELECT id FROM uploads')).toEqual([])
    expect(h.objects.size).toBe(0)
  } finally { await h.close() }
})
