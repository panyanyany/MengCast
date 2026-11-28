import { describe, expect, test } from 'vitest'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { CreditTransactionStep } from '../../src/server/platform/database/transactions'
import { isLedgerIdempotencyConflict } from '../../src/server/platform/database/errors'
import { createBusinessHarness } from './business-harness'

const seed = { userId: 'u', orderId: 'o', generationId: 'g' }
const credit: CreditTransactionStep = { kind: 'ledger', entry: { userId: 'u', delta: 10, reason: 'purchase', refId: 'o', idempotencyKey: 'order:o' } }

for (const backend of ['d1', 'postgres'] as const) {
  describe(backend, () => {
    /** 同一业务场景与断言只切换原生持久化装配，不转换业务 SQL。 */
    async function scenario(run: (h: Awaited<ReturnType<typeof createBusinessHarness>>, execute: ReturnType<typeof createD1CreditTransactions>['execute']) => Promise<void>) {
      const h = await createBusinessHarness(backend)
      try {
        await h.seed(seed)
        const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
        await run(h, transactions.execute)
      } finally { await h.close() }
    }

    test('末尾未知写入错误使状态、流水、批次与余额全部回滚，保留数据库原异常', async () => {
      await scenario(async (h, execute) => {
        const before = await h.read(seed)
        const error = await execute({ accountIds: ['u'], steps: [credit,
          { kind: 'write', sql: "UPDATE orders SET status='paid' WHERE id='o'" },
          { kind: 'write', sql: 'UPDATE users SET email=NULL' },
        ] }).catch((failure: unknown) => failure)
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ message: expect.stringMatching(/null/i), stack: expect.any(String) })
        if (backend === 'postgres') expect(error).toMatchObject({ code: '23502', table: 'users', column: 'email' })
        expect(await h.read(seed)).toEqual(before)
      })
    })

    test('先写失败状态再原路退款；重复冲突拒绝并回滚其他业务写入', async () => {
      await scenario(async (h, execute) => {
        await execute({ accountIds: ['u'], steps: [credit, { kind: 'ledger', entry: {
          userId: 'u', delta: -10, reason: 'generation', refId: 'g', idempotencyKey: 'generation:g',
        } }] })
        const refund: CreditTransactionStep = { kind: 'generationRefund', userId: 'u', generationId: 'g', note: 'failed' }
        await execute({ accountIds: ['u'], steps: [
          { kind: 'write', sql: "UPDATE generations SET status='failed',refunded=1 WHERE id='g'" }, refund,
        ] })
        expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'failed' })
        const before = await h.read(seed)
        const error = await execute({ accountIds: ['u'], steps: [
          { kind: 'write', sql: "UPDATE orders SET status='paid' WHERE id='o'" }, refund,
        ] }).catch((failure: unknown) => failure)
        expect(isLedgerIdempotencyConflict(error)).toBe(true)
        expect(isLedgerIdempotencyConflict(new Error('unrelated bug'))).toBe(false)
        expect(await h.read(seed)).toEqual(before)
      })
    })

    test('任务及订阅真实归属不匹配时拒绝，包括申报账户已存在的情况', async () => {
      await scenario(async (h, execute) => {
        await h.seed({ userId: 'v', orderId: 'ov', generationId: 'gv' })
        await h.database.execute("INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,status,credits_per_month,amount_cents,currency,interval,created_at,updated_at) VALUES ('s','v','mock','ps','p','active',10,100,'USD','month','2026-01-01','2026-01-01')")
        const before = await h.read(seed)
        const steps: CreditTransactionStep[] = [
          { kind: 'generationRefund', userId: 'u', generationId: 'gv', note: 'wrong' },
          { kind: 'alignSubscriptionGrant', userId: 'u', subscriptionId: 's', orderId: 'ov', periodStart: '2026-01-01', periodEnd: '2026-02-01', expiresAt: '2026-02-01' },
        ]
        for (const step of steps) {
          await expect(execute({ accountIds: ['u'], steps: [credit, step] })).rejects.toThrow('Credit transaction account mismatch')
          expect(await h.read(seed)).toEqual(before)
        }
      })
    })

    test('到期与回收组合保持账务三方一致，并只返回业务写行数', async () => {
      await scenario(async (h, execute) => {
        await execute({ accountIds: ['u'], steps: [credit] })
        expect(await execute({ accountIds: ['u'], steps: [
          { kind: 'clawback', entry: { userId: 'u', maxAmount: 4, reason: 'order_refund', refId: 'o', idempotencyKey: 'refund:o' } },
          { kind: 'expire', userId: 'u', now: '2030-01-01T00:00:00.000Z' },
        ] })).toEqual({ writes: [] })
        expect(await h.read(seed)).toMatchObject({ balance: 6, ledger: 6, grants: 6 })
      })
    })

    test('订阅对齐后到期作废真实批次，尾部失败仍恢复全部账务', async () => {
      await scenario(async (h, execute) => {
        await h.database.execute("INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,status,credits_per_month,amount_cents,currency,interval,current_order_id,current_period_start,current_period_end,created_at,updated_at) VALUES ('s','u','mock','ps','p','active',10,100,'USD','month','o','2026-01-01','2030-01-01','2026-01-01','2026-01-01')")
        const subscriptionCredit: CreditTransactionStep = { kind: 'ledger', entry: { ...credit.entry, reason: 'subscription', expiresAt: '2030-01-01' } }
        await execute({ accountIds: ['u'], steps: [subscriptionCredit] })
        const alignment: CreditTransactionStep = { kind: 'alignSubscriptionGrant', userId: 'u', subscriptionId: 's', orderId: 'o', periodStart: '2026-01-01', periodEnd: '2030-01-01', expiresAt: '2029-01-01', now: '2028-01-01' }
        const expiry: CreditTransactionStep = { kind: 'expire', userId: 'u', now: '2029-02-01' }
        const before = await h.read(seed)
        await expect(execute({ accountIds: ['u'], steps: [alignment, expiry,
          { kind: 'write', sql: 'UPDATE users SET email=NULL' },
        ] })).rejects.toThrow()
        expect(await h.read(seed)).toEqual(before)
        await execute({ accountIds: ['u'], steps: [alignment, expiry] })
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      })
    })

    test('写步骤返回真实行数，空步骤保持状态，漏报账户在任何写入前拒绝', async () => {
      await scenario(async (h, execute) => {
        expect(await execute({ accountIds: ['u'], steps: [] })).toEqual({ writes: [] })
        expect(await execute({ accountIds: ['u'], steps: [credit,
          { kind: 'write', sql: "UPDATE orders SET status='paid' WHERE id='o'" },
          { kind: 'write', sql: "UPDATE orders SET status='paid' WHERE id='missing'" },
        ] })).toEqual({ writes: [{ changes: 1 }, { changes: 0 }] })
        const before = await h.read(seed)
        for (const accountIds of [[], ['other'], ['u', '']]) {
          await expect(execute({ accountIds, steps: [{ kind: 'write', sql: "UPDATE orders SET status='failed'" }, credit] })).rejects.toThrow('Invalid credit transaction accounts')
          expect(await h.read(seed)).toEqual(before)
        }
      })
    })
  })
}
