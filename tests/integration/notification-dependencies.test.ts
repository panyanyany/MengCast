import { afterEach, describe, expect, it, vi } from 'vitest'
import { notifyTakedownResolved, resolveNotificationDependencies } from '../../src/server/platform/workers-notifications'
import { setupTakedownResolutionEffectsFixture, resolutionEmailView,
  resolutionSnapshot } from './takedown-resolution-effects-fixture'

afterEach(() => vi.restoreAllMocks())

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}完整通知依赖选择器`, () => {
  it('原值委派完整原生能力，查询与提醒推进仍实际落库，不读取Workers环境', async () => {
    const f = await setupTakedownResolutionEffectsFixture(backend)
    try {
      const provided = f.deps.notifications
      const resolved = resolveNotificationDependencies(provided)
      expect(resolved).toBe(provided)
      expect(await resolved.query.generationById('source')).toMatchObject({ id: 'source', user_id: 'owner', status: 'queued' })
      expect(await resolved.query.paidOrderById('order')).toBeNull()
      expect(await resolved.query.activeRecipient('owner')).toEqual({ id: 'owner', email: 'owner@example.com', locale: null })
      expect((await resolved.query.dueReminders({ dueBefore: '2036' })).map(row => row.id).sort()).toEqual(['prepare', 'resolution'])
      expect(await resolved.query.advanceReminder({ id: 'resolution', stage: 1 })).toBe(true)
      expect(await resolved.query.advanceReminder({ id: 'resolution', stage: 1 })).toBe(false)
      expect(resolved.adminEmails()).toEqual([])
      await resolved.chat('原生通知能力')
      expect(await resolutionSnapshot(f.h)).toEqual({ ...f.before,
        takedown_requests: f.before.takedown_requests.map(row => row.id === 'resolution'
          ? { ...row, reminder_stage: 1 } : row),
      })
      expect(f.send).not.toHaveBeenCalled()
      expect(await f.auditRows()).toEqual([])
      expect(await f.emailRows()).toEqual([])
    } finally { await f.h.close() }
  })

  for (const configured of [true, false]) it(`真实完整委派保留旧resolved邮件、locale、去重及configured=${configured}政策`, async () => {
    const f = await setupTakedownResolutionEffectsFixture(backend)
    try {
      await f.h.database.execute("UPDATE takedown_requests SET locale='zh' WHERE id='resolution'")
      const result = await f.resolve()
      if (result.kind !== 'completed' || result.action !== 'remove' || result.report === null) {
        throw new Error('Expected actual native remove completion with report')
      }
      const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
      f.configured(configured)
      const deps = resolveNotificationDependencies(f.deps.notifications)
      await notifyTakedownResolved(deps, result.report, 'removed', result.owners)
      const status = configured ? 'sent' : 'skipped'
      const attempts = configured ? 1 : 0
      expect((await f.emailRows()).map(resolutionEmailView)).toEqual([
        { key: 'content_removed:resolution:owner', template: 'content_removed', to: 'owner@example.com',
          userId: 'owner', locale: 'en', params: { reportId: 'resolution', videos: 2 }, status, attempts },
        { key: 'takedown_resolved:resolution', template: 'takedown_resolved', to: 'reporter@example.com',
          userId: null, locale: 'zh', params: { reportId: 'resolution', outcome: 'removed' }, status, attempts },
      ])
      const rows = await f.emailRows()
      expect(rows.map(row => row.last_error)).toEqual(configured ? [null, null] : ['email_not_configured', 'email_not_configured'])
      // 后来配置变化不能改写同事件原入箱行，也不把skipped自动当作新邮件发送。
      f.configured(!configured)
      await notifyTakedownResolved(resolveNotificationDependencies(deps), result.report, 'removed', result.owners)
      expect(await f.emailRows()).toEqual(rows)
      expect(f.send).toHaveBeenCalledTimes(configured ? 2 : 0)
      const after = await resolutionSnapshot(f.h)
      for (const table of Object.keys(committed).filter(table => table !== 'email_outbox')) {
        expect(after[table]).toEqual(committed[table])
      }
      expect([...f.bucket.present]).toEqual(physical)
      expect(f.calls.audit).toBe(0)
    } finally { await f.h.close() }
  })
})
