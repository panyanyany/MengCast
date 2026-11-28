import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createNativeServices } from '../../src/server/platform/native-services'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { enqueueEmails } from '../../src/server/email'
import { adminAlerts, notifyContactMessage } from '../../src/server/notifications'
import { mockPaidKey } from '../../src/server/payments'
import type { PaidEvent } from '../../src/server/payments/types'
import { createBusinessHarness } from './business-harness'

/** 同一PG与两个独立Redis客户端：只有随机项目命名空间共享，不清理其他数据。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  const url = integrationTargets(process.env).redisUrl
  const redis = createApiRedis(url), peerRedis = createApiRedis(url)
  const configuration = { project: `native-services-${randomUUID()}`, payment: { APP_ENV: 'development', PAYMENT_PROVIDER: 'mock' } }
  const first = createNativeServices({ database: h.pool!, redis }, configuration)
  const peer = createNativeServices({ database: h.pool!, redis: peerRedis }, configuration)
  const notifications = createNativeNotifications(h.pool!, { email: { siteUrl: 'https://site.example' },
    adminEmails: ' OWNER@Example.COM , ,Second@Example.com,owner@example.com ', chatWebhookUrl: undefined })
  return { h, redis, first, peer, notifications,
    async close() {
      try { await first.cache.clear() }
      finally { try { await Promise.all([redis.close(), peerRedis.close()]) } finally { await h.close() } }
    },
  }
}

it('原生设置每次读PG权威版本；独立Redis连接旧缓存不遮蔽原子设置与审计', async () => {
  const f = await setup()
  try {
    await f.h.database.execute("INSERT INTO users(id,email,role,created_at) VALUES ('admin','admin@example.com','admin','2026')")
    const before = await f.first.loadSettings()
    expect(await f.peer.loadSettings()).toEqual(before)
    const saved = await createPostgresSettingsSaveStore(f.h.pool!).save({ adminId: 'admin',
      patch: { signupBonusCredits: before.signupBonusCredits + 7 }, now: '2026-10-29T00:00:00.000Z' })
    expect(saved.changed).toBe(true)
    expect((await f.peer.loadSettings()).signupBonusCredits).toBe(before.signupBonusCredits + 7)
    expect((await f.first.loadSettings()).signupBonusCredits).toBe(before.signupBonusCredits + 7)
    expect(await f.h.database.query('SELECT action,target_id FROM admin_audit')).toEqual([{ action: 'settings.update', target_id: 'runtime' }])
  } finally { await f.close() }
})

it('真实Redis mock支付事实跨连接共享，普通配置选商家且坏协议不能伪装miss', async () => {
  const f = await setup()
  try {
    expect(f.first.providerFor('').id).toBe('mock')
    expect(await f.peer.payment.mockPaidLookup.get('order')).toBeNull()
    const event: PaidEvent = { kind: 'paid', eventId: 'event', eventType: 'paid', orderId: 'order',
      providerOrderId: null, providerPaymentId: null, paidAmount: '1.00', paidCurrency: 'USD', paidAmountCents: 100 }
    await f.first.payment.mockPaidLookup.save('order', event)
    expect(await f.peer.payment.mockPaidLookup.get('order')).toEqual(event)
    // 用现公开业务key检验持久损坏，而非把异常转换成未支付。
    await f.first.cache.put(mockPaidKey('broken'), '{')
    await expect(f.peer.payment.mockPaidLookup.get('broken')).rejects.toBeInstanceOf(SyntaxError)
  } finally { await f.close() }
})

it('真实管理员规范化与重复策略沿原规则，通知只为管理员形成唯一skipped发件箱', async () => {
  const f = await setup()
  try {
    expect(f.notifications.adminEmails()).toEqual(['owner@example.com', 'second@example.com', 'owner@example.com'])
    const message = { id: 'contact', email: 'visitor@example.com', topic: 'general', message: '实际持久通知内容' }
    await notifyContactMessage(f.notifications, message)
    await notifyContactMessage(f.notifications, message)
    const rows = await f.h.database.query('SELECT dedupe_key,to_email,locale,status,attempts FROM email_outbox ORDER BY to_email')
    expect(rows).toEqual([
      { dedupe_key: 'admin_contact:contact:owner@example.com', to_email: 'owner@example.com', locale: 'zh', status: 'skipped', attempts: 0 },
      { dedupe_key: 'admin_contact:contact:second@example.com', to_email: 'second@example.com', locale: 'zh', status: 'skipped', attempts: 0 },
    ])
    expect(await f.notifications.query.activeRecipient('absent')).toBeNull()
  } finally { await f.close() }
})

it('原生PG驱动失败对象及堆栈原样穿过工厂与严格入箱边界', async () => {
  const f = await setup()
  try {
    let original: unknown
    const database = { async query(sql: string, parameters?: unknown[]) {
      try { return await f.h.pool!.query(sql, parameters) }
      catch (error) { original = error; throw error }
    }, async connect() {
      const client = await f.h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
          try { return await target.query(sql, parameters) }
          catch (error) { original = error; throw error }
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
    } }
    const service = createNativeServices({ database, redis: f.redis },
      { project: 'unused', payment: {} })
    await f.h.database.execute('DROP TABLE settings_state')
    const settingsError = await service.loadSettings().catch(error => error)
    expect(settingsError).toBe(original)
    expect(settingsError.stack).toBe((original as Error).stack)
    const notifications = createNativeNotifications(database, { email: { siteUrl: 'https://site.example' }, adminEmails: 'admin@example.com', chatWebhookUrl: undefined })
    await f.h.database.execute('DROP TABLE email_outbox')
    const error = await enqueueEmails(notifications.email, adminAlerts(notifications, 'probe', () => ({ template: 'admin_contact',
      params: { messageId: 'm', topic: 'general', email: 'visitor@example.com', message: '实际错误传播' } }))).catch(error => error)
    expect(error).toBe(original)
    expect(error.stack).toBe((original as Error).stack)
  } finally { await f.close() }
})
