import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { vi } from 'vitest'
import { site } from '../../src/config/site'
import { createGeneration, type GenerationCreateInput } from '../../src/server/generation-create'
import { createGenerationRequestRoutes } from '../../src/server/routes/generation-create'
import { getSettings } from '../../src/server/settings'
import { ledgerStatements } from '../../src/server/credits'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1GenerationCreatePreflightStore } from '../../src/server/platform/database/d1-generation-create-preflight-store'
import { createPostgresGenerationCreatePreflightStore } from '../../src/server/platform/database/postgres-generation-create-preflight-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { ApiError, nowIso, sha256Hex } from '../../src/server/util'
import type { AppContext } from '../../src/server/types'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

/** 原生子路由宿主不提供Env；sid策略显式固定，身份与设置逐请求读真实数据库。 */
export async function setupGenerationHttp(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,locale,created_at) VALUES('owner','owner@example.com','en','2026-01-01'),('other','other@example.com','en','2026-01-01')")
    await h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES('admin','admin@example.com','admin','2026-01-01')")
    await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,write_state,created_at) VALUES('upload','owner','uploads/owner','image/png',1,'ready','2026-01-01'),('foreign','other','uploads/other','image/png',1,'ready','2026-01-01')")
    const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
    await sessions.create({ id: await sha256Hex('owner'), userId: 'owner', expiresAt: '2099-01-01', createdAt: nowIso(), userAgent: null, ip: null })
    const credit = { userId: 'owner', delta: 100, reason: 'purchase' as const, idempotencyKey: 'fixture:credit' }
    if (h.d1) await h.d1.batch(ledgerStatements(h.d1, credit))
    else await postPostgresLedger(h.pool!, credit)
    const settings = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
    const save = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
    const preflight = h.d1 ? createD1GenerationCreatePreflightStore(h.d1) : createPostgresGenerationCreatePreflightStore(h.pool!)
    const store = h.d1 ? createD1GenerationCreateStore(h.d1) : createPostgresGenerationCreateStore(h.pool!)
    const failureStore = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
    const cache = new Map<string, string>()
    const enqueue = vi.fn(async (_id: string) => {})
    const limit = vi.fn(async (_id: string) => {})
    const beforeCreate = vi.fn(async () => {})
    const creation = { store, enqueueSubmit: enqueue, failure: { store: failureStore, notifyFinished: async () => {} } }
    let caught: unknown
    const host = new Hono<AppContext>()
    host.onError((error, c) => {
      caught = error
      if (error instanceof ApiError) return new Response(JSON.stringify({ error: error.code }), { status: error.status })
      return c.json({ error: 'internal_error' }, 500)
    })
    host.use('*', async (c, next) => {
      const token = getCookie(c, 'sid')
      c.set('user', token ? await sessions.load(await sha256Hex(token), nowIso()) : null)
      await next()
    })
    host.route('/', createGenerationRequestRoutes<AppContext>({ preflight, limit, providerId: () => 'mock',
      loadSettings: () => getSettings({ store: settings, cache: {
        get: async key => cache.get(key) ?? null, put: async (key, value) => { cache.set(key, value) }, delete: async key => { cache.delete(key) },
      } }), create: async (input: GenerationCreateInput) => { await beforeCreate(); return createGeneration(creation, input) } }))
    const request = (patch: Record<string, unknown> = {}, cookie = 'sid=owner') => host.request('http://localhost/api/generations', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId: 'upload', durationId: site.durations[0]!.id, ...patch }),
    })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { ...h, request, preflight, enqueue, limit, beforeCreate, creation, caught: () => caught, snapshot,
      save: (patch: unknown) => save.save({ adminId: 'admin', patch, now: nowIso() }) }
  } catch (error) { await h.close(); throw error }
}
