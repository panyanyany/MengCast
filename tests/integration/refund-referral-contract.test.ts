import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import type { RefundCommand } from '../../src/server/payments/refund-store'

const now = '2026-10-27T00:00:00.000Z'
/** 用真实账务建立双向邀请关系，两个退款须按同一账户顺序取锁。 */
async function setup(backend: BusinessBackend, spent = false) {
  const h = await createBusinessHarness(backend)
  const marker = (n: number) => backend === 'd1' ? '?' : `$${n}`
  const post = async (userId: string, delta: number, reason: LedgerEntry['reason'], refId: string, key: string) => {
    const entry = { userId, delta, reason, refId, idempotencyKey: key }
    if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
    else await postPostgresLedger(h.pool!, entry)
  }
  for (const [user, inviter] of [['a', 'z'], ['z', 'a']]) {
    await h.seed({ userId: user, orderId: `order-${user}`, generationId: `gen-${user}` })
    await post(user, 10, 'purchase', `order-${user}`, `order:order-${user}`)
    await post(user, 7, 'referral', `order-${inviter}`, `referral:order-${inviter}`)
  }
  await h.database.execute("UPDATE orders SET status='paid',paid_amount_cents=100")
  for (const [user, inviter] of [['a', 'z'], ['z', 'a']]) {
    await h.database.execute(`INSERT INTO referrals(invitee_id,inviter_id,status,reward_order_id,reward_credits,rewarded_at,created_at) VALUES (${marker(1)},${marker(2)},'rewarded',${marker(3)},7,${marker(4)},${marker(5)})`, [user, inviter, `order-${user}`, now, now])
  }
  if (spent) await post('z', -15, 'generation', 'spent', 'generation:spent')
  return { ...h, store: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!) }
}
/** 部分退款也须整笔回收首单奖励；事件和退款键分别稳定。 */
function command(user = 'a', key = 'first'): RefundCommand {
  return { orderId: `order-${user}`, refund: { refundKey: key, amountCents: 20, note: 'refund' }, now,
    event: { provider: 'mock', eventId: `${user}-${key}`, eventType: 'refunded', orderId: `order-${user}`, status: 'processed', error: null, payload: '{}', now } }
}
/** 同时核对缓存、流水和批次，防止只更新其中一个余额。 */
async function balances(h: Awaited<ReturnType<typeof setup>>) {
  const users = await h.database.query<{ id: string; credits: number }>('SELECT id,credits FROM users ORDER BY id')
  for (const user of users) {
    const marker = h.backend === 'd1' ? '?' : '$1'
    const rows = await h.database.query<{ remaining: number }>(`SELECT remaining FROM credit_grants WHERE user_id=${marker}`, [user.id])
    const ledger = await h.database.query<{ delta: number }>(`SELECT delta FROM credit_ledger WHERE user_id=${marker}`, [user.id])
    expect(rows.reduce((sum, row) => sum + row.remaining, 0)).toBe(user.credits)
    expect(ledger.reduce((sum, row) => sum + row.delta, 0)).toBe(user.credits)
  }
  return users.map((user) => user.credits)
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 退款推荐奖励合同`, () => {
  it('首笔部分退款完整回收一次，后续与重复退款不再回收', async () => {
    const h = await setup(backend)
    try {
      await h.store.refund(command())
      expect(await balances(h)).toEqual([15, 10])
      await Promise.all([h.store.refund(command('a', 'second')), h.store.refund(command('a', 'second'))])
      expect(await balances(h)).toEqual([13, 10])
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason='referral_refund'")).toEqual([{ delta: -7 }])
      expect(await h.database.first("SELECT status FROM referrals WHERE invitee_id='a'")).toEqual({ status: 'reversed' })
    } finally { await h.close() }
  })
  it('邀请人已花积分只扣到零，仍记录完整回收状态', async () => {
    const h = await setup(backend, true)
    try {
      await h.store.refund(command())
      expect(await balances(h)).toEqual([15, 0])
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE reason='referral_refund'")).toEqual([{ delta: -2 }])
    } finally { await h.close() }
  })
  it('两账户反向退款并发不死锁，每笔奖励只回收一次', async () => {
    const h = await setup(backend)
    try {
      await Promise.all([h.store.refund(command('z')), h.store.refund(command('a'))])
      expect(await balances(h)).toEqual([8, 8])
      expect(await h.database.query("SELECT status FROM referrals")).toEqual([{ status: 'reversed' }, { status: 'reversed' }])
    } finally { await h.close() }
  }, 15000)
  it('奖励回收尾 CHECK 失败时双方账务、状态和事件整体回滚', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_reward BEFORE INSERT ON credit_ledger WHEN NEW.reason='referral_refund' BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_reward_guard'); END")
      else await h.database.execute("ALTER TABLE credit_ledger ADD CONSTRAINT unknown_reward_guard CHECK (reason<>'referral_refund')")
      const error = await h.store.refund(command()).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).stack).toBeTruthy()
      if (!h.d1) expect(error).toMatchObject({ code: '23514', constraint: 'unknown_reward_guard' })
      expect(await balances(h)).toEqual([17, 17])
      expect(await h.database.first("SELECT status,refunded_credits FROM orders WHERE id='order-a'")).toEqual({ status: 'paid', refunded_credits: 0 })
      expect(await h.database.first("SELECT status FROM referrals WHERE invitee_id='a'")).toEqual({ status: 'rewarded' })
      expect(await h.store.seen('mock', 'a-first')).toBeNull()
    } finally { await h.close() }
  })
  it('奖励订单引用另一买家时明确拒绝，不能修改锁外账户', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE referrals SET reward_order_id='corrupt' WHERE invitee_id='a'")
      await h.database.execute("UPDATE referrals SET reward_order_id='order-a' WHERE invitee_id='z'")
      await expect(h.store.refund(command())).rejects.toThrow(/reward account/)
      expect(await balances(h)).toEqual([17, 17])
      expect(await h.store.seen('mock', 'a-first')).toBeNull()
    } finally { await h.close() }
  })
})

describe('D1 推荐退款重计划错误边界', () => {
  it('专用奖励竞争重读整个退款，不省略邀请人回收', async () => {
    const h = await setup('d1')
    try {
      let calls = 0
      const db = { prepare: h.d1!.prepare.bind(h.d1), batch: async (statements: D1PreparedStatement[]) => {
        if (++calls === 1) throw new Error('CHECK constraint failed: referral_claim_guard')
        return h.d1!.batch(statements)
      } } as unknown as D1Database
      await createD1RefundStore(db).refund(command())
      expect(calls).toBe(2)
      expect(await balances(h)).toEqual([15, 10])
    } finally { await h.close() }
  })
  for (const message of ['CHECK constraint failed: unrelated_guard', 'UNIQUE constraint failed: unrelated.key', 'CHECK constraint failed: referral_claim_guard']) {
    it(`保留原错误对象和堆栈并有界重试：${message}`, async () => {
      const h = await setup('d1')
      try {
        const original = new Error(message)
        const stack = original.stack
        let calls = 0
        const db = { prepare: h.d1!.prepare.bind(h.d1), batch: async () => { calls++; throw original } } as unknown as D1Database
        await expect(createD1RefundStore(db).refund(command())).rejects.toBe(original)
        expect(original.stack).toBe(stack)
        expect(calls).toBe(message.includes('referral_claim_guard') ? 5 : 1)
        expect(await balances(h)).toEqual([17, 17])
      } finally { await h.close() }
    })
  }
})
