import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { createAdminRoutes } from '../../src/server/admin'

import { readSessionUser } from '../../src/server/accounts/session-request'
import type { AppContext } from '../../src/server/types'
import { ApiError } from '../../src/server/util'
import { setupAdminComposition } from './admin-composition-fixture'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const origin = 'http://localhost'
const reads = ['/users', '/orders', '/reports', '/orders.csv', '/redeem-codes', '/redeem-codes.csv', '/referrals',
  '/settings', '/stats', '/generations', '/takedowns', '/messages', '/payment-events', '/audit', '/emails']
const writes = ['/users/member/credits', '/users/member/status', '/users/member/role', '/orders/pending-order/reconcile',
  '/orders/pending-order/mark-paid', '/orders/pending-order/refund', '/redeem-codes', '/redeem-codes/missing/disable',
  '/settings', '/probes/storage', '/generations/terminal-generation/fail', '/takedowns/missing/resolve', '/messages/message/status', '/emails/missing/retry']
// 无输入校验的reconcile与generation.fail在下一case走真实目标，其余动作明确核协议错误。
const invalidWrites: { path: string; status: number; code: string }[] = [
  { path: '/users/member/credits', status: 400, code: 'invalid_delta' },
  { path: '/users/member/status', status: 400, code: 'invalid_status' },
  { path: '/users/member/role', status: 400, code: 'invalid_role' },
  { path: '/orders/pending-order/mark-paid', status: 400, code: 'note_required' },
  { path: '/orders/pending-order/refund', status: 409, code: 'order_not_paid' },
  { path: '/redeem-codes', status: 400, code: 'invalid_credits' },
  { path: '/redeem-codes/%21/disable', status: 404, code: 'not_found' },
  { path: '/settings', status: 400, code: 'invalid_setting' },
  { path: '/probes/invalid', status: 404, code: 'not_found' },
  { path: '/takedowns/missing/resolve', status: 400, code: 'invalid_action' },
  { path: '/messages/message/status', status: 400, code: 'invalid_status' },
  { path: '/emails/missing/retry', status: 409, code: 'email_not_configured' },
]
/** 原生HTTP无Env参数且显式禁止读取Env，真实会话仍由同一reader判断身份。 */
async function host(h: Awaited<ReturnType<typeof setupAdminComposition>>) {
  let original: unknown, caught: unknown
  const read = h.deps.operations.read
  h.deps.operations.read = { ...read, async listMessages(filter) {
    try { return await read.listMessages(filter) } catch (error) { original = error; throw error }
  } }
  const app = new Hono<AppContext>()
  app.onError((error, c) => { caught = error; return error instanceof ApiError
    ? c.json({ error: error.code }, error.status as ContentfulStatusCode) : c.json({ error: 'internal_error' }, 500) })
  app.use('*', async (c, next) => {
    c.set('user', await readSessionUser(c.req.raw, { sessions: h.sessions, cookieName: 'sid' }))
    Object.defineProperty(c, 'env', { get() { throw new Error('Native aggregate must not read Env') } })
    await next()
  })
  app.route('/api/admin', createAdminRoutes<AppContext>(h.deps))
  return { request: (path: string, method = 'GET', user = 'admin', body: unknown = {}) => {
    original = undefined; caught = undefined
    return app.request(`${origin}/api/admin${path}`, {
      method, headers: { cookie: user ? `sid=${user}` : '', origin, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    })
  }, errors: () => ({ original, caught }) }
}
/** 独立全19表快照，不由路由actual返回补期望。 */
async function snapshot(h: Awaited<ReturnType<typeof setupAdminComposition>>): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), contact_messages:
    await h.database.query<Record<string, unknown>>('SELECT * FROM contact_messages ORDER BY id'), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}完整后台聚合nativeHTTP`, () => {
  it('所有业务组保留真实路由协议，匿名/普通用户全部拒绝且19表零写', async () => {
    const h = await setupAdminComposition(backend)
    try {
      const app = await host(h), before = await snapshot(h)
      for (const path of reads) {
        expect((await app.request(path, 'GET', '')).status).toBe(401)
        expect((await app.request(path, 'GET', 'member')).status).toBe(403)
        const response = await app.request(path)
        expect(response.status, path).toBe(200)
        if (path.endsWith('.csv')) expect(response.headers.get('content-type')).toContain('text/csv')
      }
      for (const path of writes) {
        expect((await app.request(path, 'POST', '')).status).toBe(401)
        expect((await app.request(path, 'POST', 'member')).status).toBe(403)
      }
      for (const { path, status, code } of invalidWrites) {
        const response = await app.request(path, 'POST')
        expect(response.status, path).toBe(status)
        expect(await response.json()).toEqual({ error: code })
        // 明确来自注册handler的ApiError；缺路由的Hono默认404不进入错误边界。
        expect(app.errors().caught).toBeInstanceOf(ApiError)
      }
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  }, 30000)
  it('聚合实际调用原生mutation，审计身份真实且所有其它19表保持', async () => {
    const h = await setupAdminComposition(backend)
    try {
      const app = await host(h), before = await snapshot(h)
      expect((await app.request('/messages/message/status', 'POST', 'admin', { status: 'closed', adminUserId: 'forged' })).status).toBe(200)
      const reconcile = await app.request('/orders/pending-order/reconcile', 'POST')
      expect(reconcile.status).toBe(200); expect(await reconcile.json()).toEqual({ status: 'skipped' })
      const fail = await app.request('/generations/terminal-generation/fail', 'POST')
      expect(fail.status).toBe(200); expect(await fail.json()).toEqual({ ok: true })
      const audit = (action: string, target_type: string, target_id: string, detail: string | null) => ({
        id: expect.stringMatching(/^aud_/), admin_user_id: 'admin', action, target_type, target_id, detail,
        created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      })
      const after = await snapshot(h)
      expect(after.admin_audit).toHaveLength(3)
      expect(after).toEqual({ ...before, admin_audit: expect.arrayContaining([
        audit('message.status', 'message', 'message', '{"status":"closed"}'),
        audit('order.reconcile', 'order', 'pending-order', '{"status":"skipped"}'),
        audit('generation.fail', 'generation', 'terminal-generation', null),
      ]), contact_messages: before.contact_messages.map(row => ({ ...row, status: 'closed' })) })
    } finally { await h.close() }
  })
  it('完整聚合不把原生读故障变空列表，原Error身份/stack保持且19表零写', async () => {
    const h = await setupAdminComposition(backend)
    try {
      const app = await host(h), before = await snapshot(h)
      await h.database.execute('ALTER TABLE contact_messages RENAME TO unavailable_messages')
      expect((await app.request('/messages')).status).toBe(500)
      const { original, caught } = app.errors()
      expect(original).toBeInstanceOf(Error)
      expect(caught).toBe(original)
      if (!(original instanceof Error) || !(caught instanceof Error)) throw new Error('Missing actual native Error')
      expect(caught.stack).toBe(original.stack); expect(caught.stack).toBeTruthy()
      await h.database.execute('ALTER TABLE unavailable_messages RENAME TO contact_messages')
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
})
