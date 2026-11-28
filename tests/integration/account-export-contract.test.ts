import { expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPostgresAccountExportStore } from '../../src/server/platform/database/account-export-store'

it('原生 PG 导出返回本人快照', async () => {
  const h = await createBusinessHarness('postgres')
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    expect((await createPostgresAccountExportStore(h.pool!).snapshot('owner')).account[0]).toMatchObject({ id: 'owner', email: 'owner@example.com' })
  } finally { await h.close() }
})

import { describe } from 'vitest'
import { createD1AccountExportStore } from '../../src/server/platform/database/account-export-store'
import { exportFileName, exportUserData } from '../../src/server/account-export'
import type { BusinessBackend } from './business-harness'

const columns = {
  account: 'id email name avatarUrl status credits locale country createdAt lastLoginAt signupSource signupMedium signupCampaign signupDevice attribution referralCode',
  sessions: 'createdAt expiresAt userAgent ip',
  orders: 'id provider providerOrderId packageId credits amountCents currency status paidAmountCents paidCurrency refundedAmountCents refundedCredits source medium campaign country device attribution createdAt paidAt refundedAt',
  subscriptions: 'id provider planId interval creditsPerMonth amountCents currency status cancelAtPeriodEnd currentPeriodStart currentPeriodEnd createdAt endedAt',
  creditLedger: 'delta reason refId note createdAt', creditGrants: 'source amount remaining expiresAt createdAt',
  referredBy: 'status createdAt', referralsSent: 'status rejectReason rewardCredits createdAt rewardedAt reversedAt',
  uploads: 'id contentType sizeBytes sha256 createdAt expiredAt',
  generations: 'id templateId durationId durationSeconds creditsCost uploadId status errorCode refunded createdAt completedAt expiredAt removedAt shareId sharedAt',
  contactMessages: 'id email topic message status createdAt',
  takedownRequests: 'id reporterName reporterEmail contentRef reason details isDepicted status resolutionNote createdAt resolvedAt',
  emails: 'template toEmail subject status createdAt sentAt',
}
/** 两位账户在每个导出分区都有真实数据，敏感值只存在非公开投影中。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  for (const id of ['owner', 'other']) {
    await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
    // 固定的设施身份只用于种子 SQL；业务查询仍由各自原生适配器执行。
    await h.database.execute(`UPDATE users SET google_sub='secret-sub-${id}',attribution='{"source":"search"}' WHERE id='${id}'`)
    await h.database.execute(`UPDATE orders SET attribution='broken-json',provider_payment_id='secret-payment' WHERE user_id='${id}'`)
    await h.database.execute(`INSERT INTO sessions(id,user_id,created_at,expires_at,ip) VALUES ('session-${id}','${id}','2026-01-01','2099-01-01','own-ip')`)
    await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,created_at,updated_at) VALUES ('sub-${id}','${id}','mock','secret-remote-${id}','plan','year',10,100,'USD','active','2026-01-01','2026-01-01')`)
    await h.database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at) VALUES ('ledger-${id}','${id}',0,'admin_adjust','secret-key-${id}','2026-01-01')`)
    await h.database.execute(`INSERT INTO credit_grants(id,user_id,source,amount,remaining,created_at) VALUES ('grant-${id}','${id}','admin_adjust',1,0,'2026-01-01')`)
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('upload-${id}','${id}','secret-r2-${id}','image/png',1,'2026-01-01')`)
    await h.database.execute(`INSERT INTO contact_messages(id,user_id,email,topic,message,created_at) VALUES ('contact-${id}','${id}','${id}@example.com','help','hello','2026-01-01')`)
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,reporter_user_id,content_ref,reason,due_at,created_at) VALUES ('take-${id}','Name','${id}@example.com','${id}','video','copyright','2026-01-03','2026-01-01')`)
    await h.database.execute(`INSERT INTO email_outbox(id,user_id,to_email,dedupe_key,template,next_attempt_at,created_at) VALUES ('email-${id}','${id}','${id}@example.com','secret-dedupe-${id}','test','2026-01-01','2026-01-01')`)
  }
  await h.database.execute("INSERT INTO referrals(invitee_id,inviter_id,ip_hash,status,created_at) VALUES ('owner','other','secret-ip','pending','2026-01-01'),('other','owner','secret-ip','pending','2026-01-01')")
  const store = backend === 'd1' ? createD1AccountExportStore(h.d1!) : createPostgresAccountExportStore(h.pool!)
  return { ...h, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 导出合同`, () => {
  it('所有分区完整 camelCase 白名单、隐私范围和元信息保持一致', async () => {
    const h = await setup(backend)
    try {
      const snapshot = await h.store.snapshot('owner')
      expect(Object.keys(snapshot).sort()).toEqual(Object.keys(columns).sort())
      for (const name of Object.keys(columns) as Array<keyof typeof columns>) {
        expect(snapshot[name]).toHaveLength(1)
        expect(Object.keys(snapshot[name][0]).sort()).toEqual(columns[name].split(' ').sort())
      }
      const data = await exportUserData({ store: h.store }, 'owner')
      expect(data.account).toMatchObject({ id: 'owner', attribution: { source: 'search' } })
      expect(data.orders[0].attribution).toBe('broken-json')
      expect(data.site).toMatchObject({ name: expect.any(String), url: expect.any(String), contact: expect.any(String) })
      expect(Number.isNaN(Date.parse(data.exportedAt))).toBe(false)
      expect(JSON.stringify(data)).not.toMatch(/secret-|other@example|other-order|other-generation/)
      expect(exportFileName(new Date('2026-10-27'))).toMatch(/-my-data-2026-10-27\.json$/)
      const empty = await exportUserData({ store: h.store }, 'missing')
      expect(empty.account).toBeNull()
      expect(empty.sessions).toEqual([])
      if (backend === 'd1') {
        const envData = await exportUserData({ store: createD1AccountExportStore(h.d1!) }, 'owner')
        expect({ ...envData, exportedAt: '' }).toEqual({ ...data, exportedAt: '' })
      }
    } finally { await h.close() }
  })
})

it('PG 两分区之间真实并发提交，单次导出保持同一可重复读快照并只读', async () => {
  const h = await setup('postgres')
  let changed = false, released = 0, readOnly = ''
  try {
    const store = createPostgresAccountExportStore({ async connect() {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'release') return () => { released++; target.release() }
        if (key !== 'query') return Reflect.get(target, key)
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(target.query, target, args)
          if (typeof args[0] === 'string' && args[0].includes('FROM users') && !changed) {
            changed = true
            readOnly = (await target.query('SHOW transaction_read_only')).rows[0].transaction_read_only
            await h.pool!.query("BEGIN; UPDATE users SET name='Concurrent' WHERE id='owner'; INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES ('late-session','owner','2026-01-02','2099-01-01'); COMMIT")
          }
          return result
        }
      } })
    } })
    const first = await exportUserData({ store }, 'owner')
    expect(first.account?.name).toBeNull()
    expect(first.sessions).toHaveLength(1)
    expect(readOnly).toBe('on'); expect(released).toBe(1)
    const next = await exportUserData({ store: h.store }, 'owner')
    expect(next.account?.name).toBe('Concurrent')
    expect(next.sessions).toHaveLength(2)
  } finally { await h.close() }
})
it('PG 未知查询错误保持原对象，回滚并释放专用连接', async () => {
  const h = await setup('postgres')
  let original: unknown, released = 0, rollback = false
  try {
    await h.database.execute('DROP TABLE contact_messages')
    const store = createPostgresAccountExportStore({ async connect() {
      const client = await h.pool!.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'release') return () => { released++; target.release() }
        if (key !== 'query') return Reflect.get(target, key)
        return async (...args: unknown[]) => {
          if (args[0] === 'ROLLBACK') rollback = true
          try { return await Reflect.apply(target.query, target, args) } catch (error) { original = error; throw error }
        }
      } })
    } })
    const error = await exportUserData({ store }, 'owner').catch((e: unknown) => e)
    expect(error).toBe(original); expect(error).toMatchObject({ code: '42P01', stack: expect.any(String) })
    expect(rollback).toBe(true); expect(released).toBe(1)
    expect((await h.pool!.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }])
  } finally { await h.close() }
})
it('D1能力单批导出遇未知查询错误保持原异常', async () => {
  const h = await setup('d1')
  let original: unknown
  try {
    await h.database.execute('DROP TABLE contact_messages')
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => { try { return await batch(statements) } catch (error) { original = error; throw error } }
    const error = await exportUserData({ store: createD1AccountExportStore(h.d1!) }, 'owner').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
    expect(error).toHaveProperty('stack', expect.any(String))
  } finally { await h.close() }
})
