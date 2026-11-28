import { describe, expect, it } from 'vitest'
import { createD1HealthQueryStore, createPostgresHealthQueryStore } from '../../src/server/platform/database/health-query-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { HealthQueryWindows } from '../../src/server/health-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T12:00:00.000Z'
const windows: HealthQueryWindows = { generationSince: '2026-10-27T11:00:00.000Z', deadLetterSince: '2026-10-27T10:00:00.000Z', providerAccountSince: '2026-10-27T09:00:00.000Z',
  backlogBefore: '2026-10-27T11:30:00.000Z', webhookSince: '2026-10-26T12:00:00.000Z', reviewSince: '2026-10-26T00:00:00.000Z', emailSince: '2026-10-27T06:00:00.000Z', emailStuckAttempts: 3 }
const empty = { generations: { finished: 0, failed: 0, topErrors: null }, deadLetters: 0, providerAccount: { count: 0, detail: null }, backlog: 0,
  webhookFailures: { count: 0, latest: null }, paymentReview: { count: 0, latest: null }, emailFailures: 0 }
/** 状态依赖真实扣费/退款及支付入口，统计元数据修改不直接写余额。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend), p = (i: number) => h.d1 ? '?' : `$${i}`
  const store = h.d1 ? createD1HealthQueryStore(h.d1) : createPostgresHealthQueryStore(h.pool!)
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  const failures = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1' as const, database: h.d1 } : { backend: 'postgres' as const, pool: h.pool! }),
    refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!), siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
  async function generation(id: string, status: string, code: string | null = null, completed = now, updated = now, created = now) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    if (status === 'failed' || status === 'succeeded') {
      await transactions.execute({ accountIds: [id], steps: [
        { kind: 'ledger', entry: { userId: id, delta: 10, reason: 'admin_adjust', idempotencyKey: `fixture:${id}` } },
        { kind: 'ledger', entry: { userId: id, delta: -10, reason: 'generation', refId: id, idempotencyKey: `generation:${id}` } },
      ] })
      if (status === 'failed') await failures.fail({ generationId: id, code: code ?? 'unknown', message: 'fixture', now })
    }
    await h.database.execute(`UPDATE generations SET status=${p(1)},error_code=${p(2)},completed_at=${p(3)},updated_at=${p(4)},created_at=${p(5)} WHERE id=${p(6)}`, [status,code,completed,updated,created,id])
    const balance = await h.read({ userId: id, orderId: id, generationId: id }); expect(balance.balance).toBe(balance.ledger); expect(balance.balance).toBe(balance.grants)
  }
  async function order(id: string, refunded = false) {
    await h.seed({ userId: id, orderId: id, generationId: id })
    await processPaymentEvent(payment,'mock',{ kind:'paid',eventId:`paid:${id}`,eventType:'paid',orderId:id,providerOrderId:null,providerPaymentId:id,paidAmount:'1',paidCurrency:'USD',paidAmountCents:100 },'{}')
    if (refunded) await processPaymentEvent(payment,'mock',{ kind:'refunded',eventId:`refund:${id}`,eventType:'refunded',orderId:id,providerPaymentId:id,refundId:id,refundAmountCents:100,originalAmountCents:100 },'{}')
    const balance = await h.read({ userId:id,orderId:id,generationId:id }); expect(balance.balance).toBe(balance.ledger); expect(balance.balance).toBe(balance.grants)
  }
  return { ...h, store, generation, order,
    event: (id: string,status: string,orderId: string | null,error: string | null,created=now) => h.database.execute(
      `INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,error,payload,created_at) VALUES (${p(1)},'mock',${p(2)},'payment.paid',${p(3)},${p(4)},${p(5)},'{}',${p(6)})`,[id,id,orderId,status,error,created]),
    email: (id: string,status: string,attempts: number,template='generation_failed',created=now) => h.database.execute(
      `INSERT INTO email_outbox(id,dedupe_key,template,to_email,params,status,attempts,next_attempt_at,created_at) VALUES (${p(1)},${p(2)},${p(3)},'owner@example.com','{}',${p(4)},${p(5)},${p(6)},${p(7)})`,[id,id,template,status,attempts,now,created]) }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}健康十类原生统计`, () => {
  it('空集数字0及NULL摘要，无外部余额字段或虚构健康记录', async () => {
    const h = await setup(backend)
    try { expect(await h.store.readHealthStats(windows)).toEqual(empty) } finally { await h.close() }
  })
  it('生成双时间窗、排除码/top3/独立dead与provider窗口、严格30分钟backlog，全部数字局部转换', async () => {
    const h = await setup(backend)
    try {
      for (const [code,count] of [['boom',4],['dead_letter',3],['YIR_UNAUTHORIZED',2]] as const)
        for (let i=0;i<count;i++) await h.generation(`${code}${i}`,'failed',code)
      await h.generation('null','failed'); await h.generation('success','succeeded')
      await h.generation('admin','failed','admin_failed'); await h.generation('removed','failed','content_removed')
      await h.generation('old-dead','failed','dead_letter','2026-10-27T10:30:00.000Z')
      await h.generation('old-account','failed','YIR_UNAUTHORIZED','2026-10-27T09:30:00.000Z')
      // 两个索引时间条件都保持原口径；不把completed窗口替换成仅updated。
      await h.generation('old-updated','failed','boom',now,'2026-10-27T10:59:59.999Z')
      await h.generation('queued','queued',null,now,now,'2026-10-27T11:29:59.999Z')
      await h.generation('processing','processing',null,now,now,'2026-10-27T11:00:00.000Z')
      await h.generation('boundary','queued',null,now,now,windows.backlogBefore)
      const stats = await h.store.readHealthStats(windows)
      expect(stats.generations).toEqual({ finished:11,failed:10,topErrors:'boom ×4, dead_letter ×3, YIR_UNAUTHORIZED ×2' })
      expect(stats.deadLetters).toBe(4); expect(stats.providerAccount).toEqual({ count:3,detail:'YIR_UNAUTHORIZED ×3' }); expect(stats.backlog).toBe(2)
      expect(await h.store.readHealthStats({ ...windows,generationSince:'2099',deadLetterSince:'2099',providerAccountSince:'2099' })).toEqual({ ...empty,backlog:2 })
      if (h.pool) expect(typeof (await h.pool.query('SELECT COUNT(*) AS n FROM generations')).rows[0].n).toBe('string')
    } finally { await h.close() }
  },30000)
  it('NULL错误码摘要为unknown，边界时间包含且不全局修改PG解析器', async () => {
    const h = await setup(backend)
    try { await h.generation('unknown','failed',null,windows.generationSince,windows.generationSince); expect((await h.store.readHealthStats(windows)).generations).toEqual({ finished:1,failed:1,topErrors:'unknown ×1' }) }
    finally { await h.close() }
  })
  it('失败webhook最新300字/恢复排除、review orphan与mismatch付款退款排除、非告警邮件阈值与时间绑定', async () => {
    const h = await setup(backend)
    try {
      await h.order('paid'); await h.order('refunded',true)
      await h.event('failed-old','failed',null,'old','2020')
      await h.event('failed-boundary','failed',null,null,windows.webhookSince)
      await h.event('failed-new','failed',null,'x'.repeat(400))
      await h.event('recovered','processed',null,'old error','2026-10-27T12:01:00.000Z')
      await h.event('orphan','orphan',null,null)
      await h.event('orphan-paid','orphan','paid','review','2026-10-27T12:01:00.000Z')
      await h.event('mismatch-missing','mismatch','missing','review')
      await h.event('mismatch-paid','mismatch','paid','not counted','2026-10-27T12:02:00.000Z')
      await h.event('mismatch-refunded','mismatch','refunded','not counted','2026-10-27T12:03:00.000Z')
      await h.event('review-old','orphan',null,'old','2020')
      for (const [id,status,attempts,template,created] of [
        ['failed','failed',1,'generation_failed',now],['pending','pending',3,'generation_failed',now],['low','pending',2,'generation_failed',now],
        ['sent','sent',5,'generation_failed',now],['skipped','skipped',5,'generation_failed',now],['alert','failed',5,'admin_alert',now],
        ['old','failed',5,'generation_failed','2020'],['boundary','failed',0,'generation_failed',windows.emailSince],
      ] as const) await h.email(id,status,attempts,template,created)
      const stats = await h.store.readHealthStats(windows)
      expect(stats.webhookFailures).toEqual({ count:2,latest:('mock payment.paid: '+'x'.repeat(400)).slice(0,300) })
      expect(stats.paymentReview).toEqual({ count:3,latest:'mock payment.paid orphan paid: review' }); expect(stats.emailFailures).toBe(3)
      expect((await h.store.readHealthStats({ ...windows,emailStuckAttempts:4 })).emailFailures).toBe(2)
      await h.database.execute("UPDATE payment_events SET status='processed' WHERE id='failed-new'")
      expect((await h.store.readHealthStats(windows)).webhookFailures).toEqual({ count:1,latest:'mock payment.paid: ' })
      expect(await h.store.readHealthStats({ ...windows,webhookSince:'2099',reviewSince:'2099',emailSince:'2099' })).toEqual({ ...empty,backlog:2 })
      expect(await h.store.readHealthStats({ ...windows,webhookSince:"9999' OR 1=1 --",reviewSince:"9999' OR 1=1 --",emailSince:"9999' OR 1=1 --" })).toEqual({ ...empty,backlog:2 })
    } finally { await h.close() }
  })
  for (const table of ['generations','payment_events','email_outbox']) it(`${table}真实查询故障保driver原对象/stack，不变成健康0`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_${table}`)
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { if (!original) { original=error; stack=error instanceof Error ? error.stack:undefined } }
      const d1 = h.d1 && new Proxy(h.d1,{ get(target,key) {
        if (key==='prepare') return (sql: string) => {
          const wrap = (s:D1PreparedStatement):D1PreparedStatement => new Proxy(s,{ get(statement,k) {
            if (k==='bind') return (...values:unknown[]) => wrap(statement.bind(...values))
            if (k==='all') return async () => { try { return await statement.all() } catch(error) { capture(error);throw error } }
            if (k==='first') return async () => { try { return await statement.first() } catch(error) { capture(error);throw error } }
            const value=Reflect.get(statement,k);return typeof value==='function'?value.bind(statement):value
          } })
          try { return wrap(target.prepare(sql)) } catch(error) { capture(error);throw error }
        }
        const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value
      } })
      const pg = h.pool && { async query(sql:string,values?:unknown[]) { try { return await h.pool!.query(sql,values) } catch(error) { capture(error);throw error } } }
      const store=d1?createD1HealthQueryStore(d1):createPostgresHealthQueryStore(pg!)
      const error=await store.readHealthStats(windows).catch((error:unknown)=>error)
      expect(error).toBeInstanceOf(Error);expect(error).toBe(original);expect((error as Error).stack).toBe(stack);expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
