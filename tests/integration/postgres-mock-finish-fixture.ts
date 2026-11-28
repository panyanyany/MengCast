import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { setupInitialSubmission } from './submission-initial-contract'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { createPostgresMockJobs } from '../../src/server/platform/postgres-mock-jobs'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createPostgresDevEmailQueryStore } from '../../src/server/platform/database/dev-email-query-store'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { createDevMaintenanceRoutes } from '../../src/server/routes/dev-maintenance'

import type { DevMaintenanceDependencies } from '../../src/server/dev-maintenance-dependencies'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

/** 真实PG/session/notifications/SDK；其他九动作明确越界，不冒完整维护宿主。 */
export async function setupPostgresMockFinish() {
  const h = await setupInitialSubmission('postgres', false)
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  try {
    s3 = await createAccountS3Fixture()
    const storage = s3, bytes = new TextEncoder().encode('sdk template bytes'), output = 'outputs/owner/generation.mp4'
    await storage.storage.put('templates/source.mp4', new Response(bytes).body!, 'video/mp4')
    await h.database.execute(`UPDATE generations SET provider='mock',status='processing',attempts=1,
      provider_request_id='mock_generation',provider_meta=$1 WHERE id='generation'`,
    ['{"mockOutcome":"hang","readyAt":0,"sourceKey":"templates/source.mp4"}'])
    const sessions = createPostgresSessionStore(h.pool!)
    for (const userId of ['owner', 'other']) await sessions.create({ id: await sha256Hex(userId), userId,
      expiresAt: '2099', createdAt: '2026', ip: null, userAgent: null })
    const jobs = createPostgresMockJobs({ pool: h.pool!, storage: storage.storage,
      notifications: createNativeNotifications(h.pool!, { email: { siteUrl: 'http://localhost' }, adminEmails: '', chatWebhookUrl: undefined }),
      queue: { async enqueue() { throw new Error('finish must execute actual polls, not enqueue') } } })
    const outside = async () => { throw new Error('Outside mock-finish HTTP contract') }
    const deps: DevMaintenanceDependencies = { billing: createPostgresBillingQueryStore(h.pool!), emails: createPostgresDevEmailQueryStore(h.pool!),
      grantSubscriptions: outside, sweepMedia: outside, expireCredits: outside, remindTakedown: outside,
      failOwnedGeneration: outside, reconcile: outside, health: outside, backup: outside, finishOwnedMock: jobs.finishOwnedMock }
    let caught: unknown
    const ips = new WeakMap<Request, string | null>(), host = new Hono<AppContext>()
    host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
      (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
    host.use('*', async (c, next) => { c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
      Object.defineProperty(c, 'env', { get() { throw new Error('No native Env') } }); await next() })
    host.route('/', createDevMaintenanceRoutes<AppContext>(deps, { production: false, trustedClientIp: request => ips.get(request) ?? null }))
    storage.requests.length = 0
    return { h, s3: storage, bytes, output, caught: () => caught,
      request(user: string, polls: number, ip: string | null = '127.0.0.1') {
        const request = new Request('http://localhost/mock-finish', { method: 'POST', headers: { cookie: `sid=${user}`, 'content-type': 'application/json', 'cf-connecting-ip': '127.0.0.1' },
          body: JSON.stringify({ generationId: 'generation', polls }) }); ips.set(request, ip); return host.request(request)
      },
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> { const state: Record<string, Record<string, unknown>[]> = { ...await recoveryStoreSnapshot(h),
        generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') };
        return { ...state, generations: state.generations.map(row => ({ ...row, provider_meta: row.provider_meta === null ? null : JSON.parse(String(row.provider_meta)) })) } },
      async close() { try { await storage.close() } finally { await h.close() } },
    }
  } catch (error) { try { await s3?.close() } finally { await h.close() }; throw error }
}
