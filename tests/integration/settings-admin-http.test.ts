import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { getSettings, registerSettingsAdminRoutes } from '../../src/server/platform/workers-settings'
import { createSettingsAdminRoutes } from '../../src/server/settings-admin-routes'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const ORIGIN = 'http://localhost'
/** 身份、设置与审计均用真实库；支付商配置检查仅作为明确外部fixture。 */
async function setup(backend: BusinessBackend, legacy = false) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026-01-01'),('normal','normal@example.com','user','2026-01-01')")
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const userId of ['admin', 'normal']) await sessions.create({ id: await sha256Hex(userId), userId,
    expiresAt: '2099-01-01', createdAt: '2026-01-01', userAgent: null, ip: null })
  const store = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
  const save = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
  let original: unknown, caught: unknown
  const loadRows = store.loadRows, saveNative = save.save
  store.loadRows = async () => { try { return await loadRows() } catch (error) { original = error; throw error } }
  save.save = async command => { try { return await saveNative(command) } catch (error) { original = error; throw error } }
  const providerProblems = vi.fn((provider: string) => provider === 'waffo' ? ['missing provider configuration'] : [])
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    if (c.req.method === 'POST' && c.req.header('origin') !== ORIGIN) throw new ApiError(403, 'bad_origin')
    c.set('user', await loadSessionUser(c))
    await next()
  })
  const routes = legacy ? new Hono<AppContext>() : createSettingsAdminRoutes<AppContext>({ store, save, paymentProvider: 'dodo', providerProblems })
  if (legacy) registerSettingsAdminRoutes(routes)
  host.route('/admin', routes)
  const request = (values?: unknown, user = 'admin', origin = ORIGIN) => host.request(ORIGIN + '/admin/settings', {
    method: values === undefined ? 'GET' : 'POST', headers: { origin, cookie: user ? `sid=${user}` : '', 'content-type': 'application/json' },
    ...(values === undefined ? {} : { body: JSON.stringify({ values, adminId: 'normal' }) }),
  }, (legacy ? { DB: h.d1, PAYMENT_PROVIDER: 'dodo' } : {}) as Env)
  return { ...h, request, store, providerProblems, original: () => original, caught: () => caught }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 设置后台HTTP`, () => {
  it('匿名/普通用户/CSRF拒绝，GET和POST都要求管理员且无写入', async () => {
    const h = await setup(backend)
    try {
      for (const values of [undefined, { maintenance: true }]) {
        expect((await h.request(values, '')).status).toBe(401)
        expect((await h.request(values, 'normal')).status).toBe(403)
      }
      expect((await h.request({ maintenance: true }, 'admin', 'http://evil.test')).status).toBe(403)
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.store.readRevision()).toBe('initial')
    } finally { await h.close() }
  })

  it('原值和缺失修改人元信息直接读取；部署默认标签正确，读取不写审计', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO settings VALUES ('announcement.zh','\"中文公告\"','deleted-admin','old')")
      expect(await (await h.request()).json()).toMatchObject({ values: { 'announcement.zh': '中文公告', maintenance: false },
        defaults: { 'announcement.zh': '' }, overrides: [{ key: 'announcement.zh', updatedAt: 'old', updatedBy: null }] })
      const view = await (await h.request()).json() as { fields: { key: string; options?: { value: string; label: string }[] }[] }
      expect(view.fields.find(field => field.key === 'paymentProvider')?.options?.[0]).toEqual({ value: '', label: '跟随部署配置（PAYMENT_PROVIDER=dodo）' })
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })

  it('整体patch或支付配置拒绝不写入，校验先于目标支付商检测', async () => {
    const h = await setup(backend)
    try {
      for (const patch of [{ maintenance: true, unknown: 1, paymentProvider: 'waffo' }, { maintenance: 'true' }, {}])
        expect((await h.request(patch)).status).toBe(400)
      expect(h.providerProblems).not.toHaveBeenCalled()
      expect((await h.request({ maintenance: true, paymentProvider: 'waffo' })).status).toBe(400)
      expect(h.providerProblems).toHaveBeenCalledWith('waffo')
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })

  it('有效保存返回最新值，可信身份单次审计+版本；重复无审计，默认值删行', async () => {
    const h = await setup(backend)
    try {
      expect(await (await h.request({ maintenance: true, 'announcement.zh': '  新公告\n上线  ' })).json())
        .toMatchObject({ values: { maintenance: true, 'announcement.zh': '新公告 上线' } })
      const audit = await h.database.query<{ id: string; admin_user_id: string; detail: string }>('SELECT * FROM admin_audit')
      expect(audit).toHaveLength(1)
      expect(audit[0]?.admin_user_id).toBe('admin')
      expect(JSON.parse(audit[0]!.detail)).toMatchObject({ maintenance: { from: false, to: true } })
      expect(await h.store.readRevision()).toBe(audit[0]!.id)
      expect((await h.request({ maintenance: true })).status).toBe(200)
      expect(await h.database.query('SELECT * FROM admin_audit')).toHaveLength(1)
      expect((await h.request({ maintenance: false })).status).toBe(200)
      expect(await h.database.query("SELECT * FROM settings WHERE key='maintenance'")).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toHaveLength(2)
    } finally { await h.close() }
  })

  it('已知坏DB的GET/POST明确安全报键，未知DB错误保留原对象', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO settings VALUES ('maintenance','{PRIVATE_VALUE',NULL,'old')")
      for (const values of [undefined, { checkoutPaused: true }]) {
        expect((await h.request(values)).status).toBe(500)
        expect((h.caught() as Error).message).toBe('Invalid stored setting maintenance: invalid JSON')
        expect(String((h.caught() as Error).stack)).not.toContain('PRIVATE_VALUE')
        expect(h.caught()).not.toHaveProperty('cause')
      }
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.store.readRevision()).toBe('initial')
      await h.database.execute('ALTER TABLE settings RENAME COLUMN value TO unavailable_value')
      expect((await h.request()).status).toBe(500)
      expect(h.caught()).toBe(h.original())
      expect((h.caught() as Error).stack).toBe((h.original() as Error).stack)
    } finally { await h.close() }
  })

  it('实际尾部数据库约束失败500，设置/审计/版本全回滚且保留原错', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_revision BEFORE UPDATE ON settings_state BEGIN SELECT RAISE(ABORT,'settings_http_tail'); END")
      else await h.database.execute("ALTER TABLE settings_state ADD CONSTRAINT settings_http_tail CHECK(revision='initial')")
      expect((await h.request({ maintenance: true, checkoutPaused: true })).status).toBe(500)
      expect(h.original()).toBeInstanceOf(Error)
      expect(h.caught()).toBe(h.original())
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.store.readRevision()).toBe('initial')
    } finally { await h.close() }
  })
})

it('默认Workers注册沿用原生保存，缺KV也能保存，随后首次读取按新版本填缓存', async () => {
  const h = await setup('d1', true)
  try {
    expect((await h.request({ maintenance: true })).status).toBe(200)
    expect(await h.database.query('SELECT * FROM admin_audit')).toHaveLength(1)
    const revision = await h.store.readRevision()
    expect(revision).not.toBe('initial')
    expect((await getSettings({ DB: h.d1, KV: h.kv } as unknown as Env)).maintenance).toBe(true)
    expect(h.kv.store.get(`settings:v2:${revision}`)).toBe('{"maintenance":true}')
  } finally { await h.close() }
})
