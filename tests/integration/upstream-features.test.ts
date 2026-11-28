import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createDisputeStore } from '#/server/platform/database/dispute-store'
import { createPaymentStore } from '#/server/platform/database/payment-store'
import { processRiskEvent } from '#/server/order-risk'
import { ledgerStatements } from '#/server/credits'
import { postPostgresLedger } from '#/server/platform/database/postgres-credits'
import { createHandoffStore } from '#/server/platform/database/handoff-store'
import { createVerifyQuery } from '#/server/platform/database/verify-store'
import type { DisputeEvent } from '#/server/payments/types'

const now = '2026-11-04T10:00:00.000Z'
/** 两库均执行真实事务，不用内存账务替代资金和原子领取。 */
describe.each(['d1','postgres'] as const)('%s 上游功能事务合同', backend => {
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed({ userId: 'u',orderId: 'o',generationId: 'g' })
    await h.database.execute("UPDATE orders SET status='paid',paid_amount_cents=100,provider_payment_id='pay' WHERE id='o'")
    const entry = { userId: 'u',delta: 10,reason: 'purchase' as const,refId: 'o',idempotencyKey: 'order:o' }
    if (h.d1) await h.d1.batch(ledgerStatements(h.d1,entry,now))
    else await postPostgresLedger(h.pool!,entry)
    const source = h.d1 ? { backend: 'd1' as const,database: h.d1 } : { backend: 'postgres' as const,pool: h.pool! }
    const deps = { disputes: createDisputeStore(source),store: createPaymentStore(source),
      requestFraudRefund: async () => { throw new Error('auto refund must remain off') },notifyRisk: async () => {} }
    const event = (stage: DisputeEvent['stage'],eventId: string): DisputeEvent => ({ kind: 'disputed',eventId,
      eventType: `mock.${stage}`,orderId: 'o',providerPaymentId: 'pay',disputeId: 'dp',stage,amountCents: 100,reason: null })
    return { ...h,event,process: (stage: DisputeEvent['stage'],id: string) => processRiskEvent(deps,'mock',event(stage,id),'{}') }
  }
  it('并发重复opened只有一笔回收，胜诉恢复一次且三份余额一致', async () => {
    const h = await setup()
    try {
      const results = await Promise.allSettled([h.process('opened','a'),h.process('opened','b')])
      expect(results.some(r => r.status === 'fulfilled' && r.value.status === 'processed')).toBe(true)
      // D1快照竞争允许请求失败后重投，不能误报重复成功。
      await h.process('opened','b')
      expect(await h.read({ userId: 'u',orderId: 'o',generationId: 'g' })).toMatchObject({ balance: 0,ledger: 0,grants: 0 })
      await h.process('won','c'); await h.process('won','d')
      expect(await h.read({ userId: 'u',orderId: 'o',generationId: 'g' })).toMatchObject({ balance: 10,ledger: 10,grants: 10 })
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason='dispute'")).toEqual([{ delta: -10 }])
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason='dispute_won'")).toEqual([{ delta: 10 }])
    } finally { await h.close() }
  })
  it('封禁后胜诉只登记终态，不恢复可消费积分', async () => {
    const h = await setup()
    try {
      await h.process('opened','a')
      await h.database.execute("UPDATE users SET status='banned' WHERE id='u'")
      await h.process('won','b')
      expect(await h.read({ userId: 'u',orderId: 'o',generationId: 'g' })).toMatchObject({ balance: 0,ledger: 0,grants: 0 })
      expect(await h.database.first("SELECT dispute_status FROM orders WHERE id='o'")).toEqual({ dispute_status: 'won' })
    } finally { await h.close() }
  })
  it('未知账务异常回滚订单及事件，原始异常不被当作重复', async () => {
    const h = await setup()
    try {
      if (h.d1) await h.database.execute(`CREATE TRIGGER reject_dispute BEFORE INSERT ON credit_ledger WHEN NEW.reason='dispute' BEGIN SELECT RAISE(ABORT,'injected dispute failure'); END`)
      else {
        await h.database.execute(`CREATE FUNCTION reject_dispute() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.reason='dispute' THEN RAISE EXCEPTION 'injected dispute failure'; END IF; RETURN NEW; END $$`)
        await h.database.execute('CREATE TRIGGER reject_dispute BEFORE INSERT ON credit_ledger FOR EACH ROW EXECUTE FUNCTION reject_dispute()')
      }
      await expect(h.process('opened','failure')).rejects.toThrow('injected dispute failure')
      expect(await h.read({ userId: 'u',orderId: 'o',generationId: 'g' })).toMatchObject({ balance: 10,ledger: 10,grants: 10 })
      expect(await h.database.first("SELECT dispute_status FROM orders WHERE id='o'")).toEqual({ dispute_status: null })
      expect(await h.database.first("SELECT status FROM payment_events WHERE event_id='failure'")).toEqual({ status: 'failed' })
    } finally { await h.close() }
  })
  it('手机状态并发领取唯一，过期不能复用；验证查询过滤不可公开成片', async () => {
    const h = await setup()
    try {
      const store = createHandoffStore(h.database,backend)
      await store.create('hash','2099')
      expect(await store.transition('hash','pending','ready',now)).toBe(true)
      expect((await Promise.all([store.transition('hash','ready','consumed',now),store.transition('hash','ready','consumed',now)])).filter(Boolean)).toHaveLength(1)
      await store.create('expired','2020')
      expect(await store.transition('expired','pending','ready',now)).toBe(false)
      const verify = createVerifyQuery(h.database,backend)
      expect(await verify('g')).toBeNull()
      await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='out' WHERE id='g'")
      expect(await verify('g')).toMatchObject({ provider: 'mock' })
      await h.database.execute("UPDATE generations SET removed_at='2026' WHERE id='g'")
      expect(await verify('g')).toBeNull()
    } finally { await h.close() }
  })
})
