import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ledgerStatements } from '#/server/credits'
import { batchWithOptional } from '#/server/platform/database/payment-optional'
import { processWorkersPaymentEvent as processPaymentEvent } from '#/server/platform/workers-payment-events'
import { referralClawbackStatements, referralRewardStatements } from '../../src/server/platform/database/d1-referral-ledger'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

// 在真实 SQLite 事务边界制造约束失败，不替换账务和邀请业务函数。
describe('支付可选邀请断言', () => {
  let sqlite: DatabaseSync
  let db: D1Database
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    db = d1Shim(sqlite) as unknown as D1Database
    sqlite.exec(`
      INSERT INTO users (id, email, credits, created_at) VALUES
        ('buyer', 'buyer@example.com', 0, '2026-01-01'), ('inviter', 'inviter@example.com', 0, '2026-01-01');
      INSERT INTO referrals (invitee_id, inviter_id, status, created_at)
        VALUES ('buyer', 'inviter', 'pending', '2026-01-01');
      INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
        VALUES ('order', 'buyer', 'mock', 'starter', 20, 990, 'USD', 'pending', '2026-01-01', '2026-01-01');
    `)
  })
  afterEach(() => sqlite.close())

  // 使用正式入账入口，邀请账务的未知 CHECK 必须使支付整体回滚。
  it('邀请账务未知 CHECK 不得被省略并报告付款成功', async () => {
    sqlite.exec(`
      CREATE TABLE unknown_guard (ok INTEGER CONSTRAINT unknown_reward_guard CHECK (ok = 1));
      CREATE TRIGGER reject_reward BEFORE INSERT ON credit_grants WHEN NEW.source = 'referral'
        BEGIN INSERT INTO unknown_guard VALUES (0); END;
    `)
    const event = {
      kind: 'paid' as const, eventId: 'event', eventType: 'mock.paid', orderId: 'order',
      providerOrderId: null, providerPaymentId: 'payment', paidAmount: '9.90', paidCurrency: 'USD', paidAmountCents: 990,
    }
    await expect(processPaymentEvent({ DB: db, KV: kvShim() } as unknown as Env, 'mock', event, '{}'))
      .rejects.toThrow('unknown_reward_guard')
    expect(sqlite.prepare('SELECT status FROM orders').get()).toMatchObject({ status: 'pending' })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_ledger').get()).toMatchObject({ n: 0 })
    expect(sqlite.prepare('SELECT SUM(credits) AS n FROM users').get()).toMatchObject({ n: 0 })
    expect(sqlite.prepare('SELECT status FROM referrals').get()).toMatchObject({ status: 'pending' })
  })

  // 先构造两份待处理奖励，模拟读取后另一订单先领取；第二笔只入账必需积分。
  it('预期邀请争抢仍入账且只奖励一次，追回争抢也只回收一次', async () => {
    const first = await referralRewardStatements(db, { id: 'order', user_id: 'buyer' }, 5)
    const stale = await referralRewardStatements(db, { id: 'other', user_id: 'buyer' }, 5)
    await batchWithOptional(db, purchase('first'), first)
    await batchWithOptional(db, purchase('second'), stale)
    expect(balance('buyer')).toBe(40)
    expect(balance('inviter')).toBe(5)
    const reverse = await referralClawbackStatements(db, { id: 'order' })
    const staleReverse = await referralClawbackStatements(db, { id: 'order' })
    await batchWithOptional(db, [], reverse)
    await batchWithOptional(db, [], staleReverse)
    expect(balance('inviter')).toBe(0)
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE reason = 'referral'").get()).toMatchObject({ n: 1 })
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE reason = 'referral_refund'").get()).toMatchObject({ n: 1 })
  })

  // 数据库边界记录原始异常，再包一层带 cause 的驱动错误；调用方必须原样传播。
  it('必需 CHECK 失败不重试，保留同一异常及 cause/stack，账务回滚', async () => {
    let original: Error | undefined
    let attempts = 0
    const boundary = {
      ...db,
      async batch(statements: D1PreparedStatement[]) {
        attempts++
        try { return await db.batch(statements) } catch (cause) {
          const error = new Error(cause instanceof Error ? cause.message : String(cause), { cause })
          original ??= error
          throw error
        }
      },
    } as D1Database
    const optional = await referralRewardStatements(db, { id: 'order', user_id: 'buyer' }, 5)
    const failure = await batchWithOptional(boundary, [...purchase('failed'), db.prepare('INSERT INTO credit_guard VALUES (0)')], optional)
      .then(() => null, (error: unknown) => error)
    expect(failure).toBe(original)
    expect(failure).toHaveProperty('stack', original!.stack)
    expect(failure).toHaveProperty('cause.message', 'CHECK constraint failed: credit_allocation_guard')
    expect(attempts).toBe(1)
    expect(balance('buyer')).toBe(0)
    expect(balance('inviter')).toBe(0)
  })

  // 必需入账与奖励共享同一事务，使用不同业务幂等键。
  function purchase(key: string) {
    return ledgerStatements(db, { userId: 'buyer', delta: 20, reason: 'purchase', idempotencyKey: key })
  }
  function balance(id: string) {
    return (sqlite.prepare('SELECT credits FROM users WHERE id = ?').get(id) as { credits: number }).credits
  }
})
