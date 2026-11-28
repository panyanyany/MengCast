import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import type { PaymentCommit } from '../../src/server/payments/fulfillment-store'
import { site } from '../../src/config/site'

const now = '2026-10-27T00:00:00.000Z'
/** 真实订单与奖励共用提交，不伪造平台依赖。 */
function command(id: string, credits = 7): Extract<PaymentCommit, { kind: 'payment' }> {
  return { kind: 'payment', accountIds: ['buyer'], referralCredits: credits,
    ledger: { userId: 'buyer', delta: 10, reason: 'purchase', refId: id, idempotencyKey: `order:${id}` },
    order: { id, mode: 'paid', now, event: { kind: 'paid', eventId: id, eventType: 'paid', orderId: id, providerOrderId: null, providerPaymentId: null, paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 } },
    event: { provider: 'mock', eventId: id, eventType: 'paid', orderId: id, status: 'processed', error: null, payload: '{}', now } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`邀请付款 ${backend}`, () => {
  /** 每个场景使用独立数据库；SQL 常量仅建立测试业务状态。 */
  async function setup(status = 'active') {
    const h = await createBusinessHarness(backend)
    await h.seed({ userId: 'buyer', orderId: 'first', generationId: 'generation' })
    await h.database.execute(`INSERT INTO users(id,email,status,created_at) VALUES ('inviter','inviter@example.com','${status}','${now}')`)
    await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer','inviter','pending','${now}')`)
    await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at) VALUES ('second','buyer','mock','starter',10,100,'USD','${now}','${now}')`)
    return { ...h, store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }) }
  }
  it('同一首单的两笔并发付款只奖励一次且买家两笔均入账', async () => {
    const h = await setup()
    try {
      await Promise.all([h.store.commit(command('first')), h.store.commit(command('second'))])
      expect(await h.database.first('SELECT credits FROM users WHERE id=\'inviter\'')).toEqual({ credits: 7 })
      expect(await h.database.first('SELECT credits FROM users WHERE id=\'buyer\'')).toEqual({ credits: 20 })
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason='referral'")).toEqual([{ delta: 7 }])
      expect(await h.database.first('SELECT status FROM referrals')).toEqual({ status: 'rewarded' })
    } finally { await h.close() }
  })
  for (const [status, credits, reason] of [['active', 0, 'paused'], ['banned', 7, 'inviter_inactive']] as const) {
    it(`首单拒绝 ${reason} 后不能用第二单补发`, async () => {
      const h = await setup(status)
      try {
        await h.store.commit(command('first', credits))
        await h.database.execute("UPDATE users SET status='active' WHERE id='inviter'")
        await h.store.commit(command('second'))
        expect(await h.database.first('SELECT status,reject_reason FROM referrals')).toEqual({ status: 'rejected', reject_reason: reason })
        expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 0 })
      } finally { await h.close() }
    })
  }
  it('月上限计入已回收奖励', async () => {
    const h = await setup()
    try {
      for (let i = 0; i < site.referralMonthlyCap; i++) {
        await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES ('old${i}','old${i}@example.com','${now}')`)
        await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,rewarded_at,created_at) VALUES ('old${i}','inviter','reversed','${now}','${now}')`)
      }
      await h.store.commit(command('first'))
      expect(await h.database.first("SELECT status,reject_reason FROM referrals WHERE invitee_id='buyer'")).toEqual({ status: 'rejected', reject_reason: 'monthly_cap' })
    } finally { await h.close() }
  })
  it('不同买家并发争取最后一个月额度时一奖一拒', async () => {
    const h = await setup()
    try {
      await h.seed({ userId: 'buyer2', orderId: 'other', generationId: 'generation2' })
      await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer2','inviter','pending','${now}')`)
      for (let i = 1; i < site.referralMonthlyCap; i++) {
        await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES ('old${i}','old${i}@example.com','${now}')`)
        await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,rewarded_at,created_at) VALUES ('old${i}','inviter','reversed','${now}','${now}')`)
      }
      const other = command('other'); other.accountIds = ['buyer2']; other.ledger!.userId = 'buyer2'
      await Promise.all([h.store.commit(command('first')), h.store.commit(other)])
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 7 })
      expect(await h.database.query("SELECT status,reject_reason FROM referrals WHERE invitee_id IN ('buyer','buyer2') ORDER BY status")).toEqual([
        { status: 'rejected', reject_reason: 'monthly_cap' }, { status: 'rewarded', reject_reason: null },
      ])
    } finally { await h.close() }
  })
  it('资格预读后邀请人停用时拒绝奖励，付款仍入账', async () => {
    const h = await setup()
    try {
      if (h.d1) {
        const batch = h.d1.batch.bind(h.d1)
        let changed = false
        h.d1.batch = async (...args) => {
          if (!changed) { changed = true; await h.database.execute("UPDATE users SET status='banned' WHERE id='inviter'") }
          return batch(...args)
        }
        await h.store.commit(command('first'))
      } else {
        const blocker = await h.pool!.connect()
        try {
          await blocker.query('BEGIN')
          await blocker.query("UPDATE users SET status='banned' WHERE id='inviter'")
          const pending = h.store.commit(command('first'))
          // 确认提交确实等待邀请人锁，再释放停用事务，不依赖固定延迟。
          for (let attempt = 0; ; attempt++) {
            await blocker.query('SELECT pg_stat_clear_snapshot()')
            const waiting = await blocker.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")
            if (waiting.rowCount) break
            if (attempt > 500) throw new Error('Payment did not wait for inviter lock')
          }
          await blocker.query('COMMIT')
          await pending
        } finally { await blocker.query('ROLLBACK'); blocker.release() }
      }
      expect(await h.database.first('SELECT status,reject_reason FROM referrals')).toEqual({ status: 'rejected', reject_reason: 'inviter_inactive' })
      expect(await h.database.first("SELECT credits FROM users WHERE id='buyer'")).toEqual({ credits: 10 })
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 0 })
    } finally { await h.close() }
  })
  it('未知奖励 CHECK 保留原异常并回滚买家、邀请人、订单及事件', async () => {
    const h = await setup()
    try {
      if (backend === 'd1') await h.database.execute("CREATE TRIGGER unknown_reward BEFORE UPDATE ON referrals WHEN NEW.status='rewarded' BEGIN SELECT RAISE(ABORT,'unknown_reward'); END")
      else await h.database.execute("ALTER TABLE referrals ADD CONSTRAINT unknown_reward CHECK(status <> 'rewarded')")
      await expect(h.store.commit(command('first'))).rejects.toThrow(/unknown_reward/)
      expect(await h.database.query('SELECT credits FROM users ORDER BY id')).toEqual([{ credits: 0 }, { credits: 0 }])
      expect(await h.store.seen('mock', 'first')).toBeNull()
      expect(await h.database.first("SELECT status FROM orders WHERE id='first'")).toEqual({ status: 'pending' })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
})
