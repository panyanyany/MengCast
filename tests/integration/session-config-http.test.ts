import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createSessionRoutes } from '../../src/server/routes/session'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { getSettings } from '../../src/server/settings'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import type { AppContext } from '../../src/server/types'
import { sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const now = '2035-05-01T00:00:00.000Z'
const owner = { id: 'owner', email: 'owner@example.com', name: '本人', avatarUrl: 'avatar', role: 'user', credits: 0, createdAt: 'old' }
const initialConfig = { googleClientId: null, turnstileSiteKey: null, devLogin: false, paymentProvider: 'stripe',
  notice: { maintenance: false, checkoutPaused: false, announcement: { en: '', zh: '' } } }
const config = { googleClientId: null, turnstileSiteKey: null, devLogin: false, paymentProvider: 'stripe' }
/** 子路由宿主使用真实reader和双库设置版本，无Env、无用户/设置快照替身。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,name,avatar_url,google_sub,locale,created_at) VALUES('owner','owner@example.com','本人','avatar','private-sub','en','old'),('other','other@example.com',NULL,NULL,NULL,'en','old')")
    await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES('admin','admin@example.com','admin','old')")
    const observed = observeRecoveryDriver(h)
    const sessions = h.d1 ? createD1SessionStore(observed.native.d1!) : createPostgresSessionStore(observed.native.pool!)
    for (const id of ['owner', 'other']) await sessions.create({ id: await sha256Hex(id), userId: id,
      expiresAt: '2099-01-01', createdAt: now, userAgent: 'private-agent', ip: 'private-ip' })
    const store = h.d1 ? createD1SettingsStore(observed.native.d1!) : createPostgresSettingsStore(observed.native.pool!)
    const save = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
    const cache = new Map<string, string>()
    let caught: unknown
    const host = new Hono<AppContext>()
    host.onError((error, c) => { caught = error; return c.json({ error: 'internal_error' }, 500) })
    host.use('*', async (c, next) => {
      c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid', now }))
      await next()
    })
    const sourceConfig = { ...config, internalSecret: 'must-not-be-public' }
    host.route('/', createSessionRoutes({ config: sourceConfig, loadSettings: () => getSettings({ store, cache: {
      get: async key => cache.get(key) ?? null, put: async (key, value) => { cache.set(key, value) }, delete: async key => { cache.delete(key) },
    } }) }))
    const request = (id = '') => host.request('http://localhost/api/me', { headers: { cookie: id ? `sid=${id}` : '' } })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { ...h, sessions, observed, request, snapshot, caught: () => caught,
      save: (patch: unknown) => save.save({ adminId: 'admin', patch, now }) }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}当前会话公开配置HTTP`, () => {
  it('本人200仅公开字段，匿名显式null及完整公开配置，不增加缓存响应规则/业务写', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      const res = await f.request('owner')
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBeNull()
      const body = await res.json()
      expect(body).toEqual({ user: owner, config: initialConfig })
      const anonymous = await f.request()
      expect(anonymous.status).toBe(200)
      expect(await anonymous.json()).toEqual({ user: null, config: initialConfig })
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('同宿主真实revision保存后读取新公告/维护/支付覆盖，身份仍逐请求读取', async () => {
    const f = await setup(backend)
    try {
      expect(await (await f.request('owner')).json()).toEqual({ user: owner, config: initialConfig })
      await f.save({ maintenance: true, checkoutPaused: true, paymentProvider: 'dodo', 'announcement.en': 'New notice', 'announcement.zh': '新公告' })
      const current = await (await f.request('owner')).json()
      expect(current).toEqual({ user: owner, config: { ...config, paymentProvider: 'dodo', notice: { maintenance: true, checkoutPaused: true,
        announcement: { en: 'New notice', zh: '新公告' } } } })
      expect(await (await f.request('other')).json()).toMatchObject({ user: { id: 'other' } })
      await f.sessions.revoke(await sha256Hex('owner'))
      expect(await (await f.request('owner')).json()).toMatchObject({ user: null })
      await f.database.execute("UPDATE users SET status='banned' WHERE id='other'")
      expect(await (await f.request('other')).json()).toMatchObject({ user: null })
    } finally { await f.close() }
  })
  it.each(['sessions', 'settings_state'] as const)('%s真实依赖故障原error/stack穿透，不返回匿名或默认配置', async table => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      await f.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_dependency`)
      try {
        const res = await f.request('owner')
        expect(res.status).toBe(500)
        expect(await res.json()).toEqual({ error: 'internal_error' })
        expect(f.observed.errors).toHaveLength(1)
        const original = f.observed.errors[0]!, caught = f.caught()
        expect(caught).toBe(original.error)
        expect(caught instanceof Error ? caught.stack : undefined).toBe(original.stack)
        expect(original.stack).toBeTruthy()
      } finally { await f.database.execute(`ALTER TABLE unavailable_dependency RENAME TO ${table}`) }
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
