import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1AdminUserQueryStore, createPostgresAdminUserQueryStore } from '../../src/server/platform/database/admin-user-query-store'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { applyPostgresLedger } from '../../src/server/platform/database/postgres-credits'

const seed = { userId: 'u', orderId: 'original', generationId: 'original-generation' }
const at = (index: number) => new Date(Date.UTC(2027, 0, 1, 0, 0, index)).toISOString()
for (const backend of ['d1', 'postgres'] as const) describe(`后台用户详情 ${backend}`, () => {
  /** 身份隔离使用真实账户，账务仅经原生统一入口建立。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    await h.seed({ userId: 'v', orderId: 'foreign-order', generationId: 'foreign-generation' })
    const store = h.d1 ? createD1AdminUserQueryStore(h.d1) : createPostgresAdminUserQueryStore(h.pool!)
    const p = (i: number) => backend === 'd1' ? '?' : `$${i}`
    return { ...h, store, p }
  }
  it('不存在和恶意id返回null；空关联保持原始用户行，不混入别人的数据', async () => {
    const h = await setup()
    try {
      expect(await h.store.findUserDetail('missing')).toBeNull()
      expect(await h.store.findUserDetail("' OR 1=1 --")).toBeNull()
      const detail = await h.store.findUserDetail('u')
      expect(detail?.user).toMatchObject({ id: 'u', credits: 0, email: 'u@example.com' })
      expect(detail?.orders.map((row) => row.id)).toEqual(['original'])
      expect(detail?.generations.map((row) => row.id)).toEqual(['original-generation'])
      expect(detail).toMatchObject({ ledger: [], grants: [], spend: [], audit: [], subscriptions: [], generationStats: [{ status: 'queued', n: 1, credits: 10 }] })
    } finally { await h.close() }
  })
  it('八类数据身份、排序和各上限，账单统计跨越50条且保留实收币种退款及大额数字', async () => {
    const h = await setup()
    try {
      const entries = Array.from({ length: 101 }, (_, i) => ({ entry: { userId: 'u', delta: 1, reason: 'admin_adjust',
        refId: `grant-${i}`, idempotencyKey: `fixture:detail:${i}`, expiresAt: i < 20 ? '2028-01-01' : null } satisfies LedgerEntry, now: at(i) }))
      const ledger = [...entries, { entry: { userId: 'u', delta: -1, reason: 'admin_adjust', idempotencyKey: 'fixture:debit' } satisfies LedgerEntry, now: at(101) },
        { entry: { userId: 'v', delta: 7, reason: 'admin_adjust', refId: 'foreign-grant', idempotencyKey: 'fixture:foreign' } satisfies LedgerEntry, now: at(102) }]
      if (h.d1) await h.d1.batch(ledger.flatMap(({ entry, now }) => ledgerStatements(h.d1!, entry, now)))
      else await withPostgresAccountTransaction(h.pool!, ['u', 'v'], async (database) => {
        for (const { entry, now } of ledger) await applyPostgresLedger(database, entry, now)
      })
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('admin','admin@example.com','now')")
      for (let i = 0; i < 52; i++) {
        await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,paid_currency,paid_amount_cents,refunded_amount_cents,created_at,updated_at)
          VALUES (${Array.from({ length: 13 }, (_, j) => h.p(j + 1)).join(',')})`,
        [`order-${i}`, 'u', 'mock', 'starter', 1, 100, 'USD', i === 0 ? 'refunded' : 'paid', i === 0 ? 'EUR' : null,
          i === 0 ? 150 : i === 1 ? null : i < 4 ? 2_000_000_000 : 200, i === 0 ? 25 : 0, at(i), at(i)])
        await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,error_message,created_at,updated_at)
          VALUES (${Array.from({ length: 12 }, (_, j) => h.p(j + 1)).join(',')})`,
        [`generation-${i}`, 'u', 'default', 'short', 5, i % 2 ? 3 : 2, 'upload', 'mock', i % 2 ? 'failed' : 'succeeded', 'private diagnostic', at(i), at(i)])
      }
      await h.database.execute("INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,created_at,updated_at) VALUES ('failed-order','u','mock','starter',1,999,'USD','failed','2026','2026')")
      for (let i = 0; i < 51; i++) await h.database.execute(`INSERT INTO admin_audit VALUES (${Array.from({ length: 7 }, (_, j) => h.p(j + 1)).join(',')})`,
        [`audit-${i}`, i % 2 ? 'missing-admin' : 'admin', 'user.update', 'user', 'u', JSON.stringify({ i }), at(i)])
      await h.database.execute("INSERT INTO admin_audit VALUES ('foreign-audit','admin','user.update','user','v','{}','2029')")
      await h.database.execute("INSERT INTO admin_audit VALUES ('wrong-type','admin','order.update','order','u','{}','2029')")
      for (let i = 0; i < 12; i++) await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,created_at,updated_at)
        VALUES (${Array.from({ length: 12 }, (_, j) => h.p(j + 1)).join(',')})`,
      [`subscription-${i}`, i === 11 ? 'v' : 'u', 'mock', `remote-${i}`, 'monthly', 'month', 1, 100, 'USD', 'active', at(i), at(i)])
      const detail = await h.store.findUserDetail('u')
      expect(detail?.user.credits).toBe(100)
      expect(detail?.orders).toHaveLength(50)
      expect(detail?.orders[0].id).toBe('order-51')
      expect(detail?.orders[49].id).toBe('order-2')
      expect(detail?.ledger).toHaveLength(100)
      expect(detail?.ledger[0]).toMatchObject({ user_id: 'u', idempotency_key: 'fixture:debit', delta: -1 })
      expect(detail?.ledger[99].ref_id).toBe('grant-2')
      expect(detail?.grants).toHaveLength(50)
      expect(detail?.grants.map((row) => row.ref_id)).toEqual(Array.from({ length: 50 }, (_, i) => `grant-${i + 1}`))
      expect(detail?.grants[18]).toMatchObject({ expires_at: '2028-01-01', remaining: 1 })
      expect(detail?.grants[19]).toMatchObject({ expires_at: null, remaining: 1 })
      expect(detail?.generations).toHaveLength(50)
      expect(detail?.generations[0]).toMatchObject({ id: 'generation-51', user_id: 'u', error_message: 'private diagnostic' })
      expect(detail?.generations[49].id).toBe('generation-2')
      expect(detail?.spend.sort((a, b) => a.currency.localeCompare(b.currency))).toEqual([
        { currency: 'EUR', orders: 1, paid_cents: 150, refunded_cents: 25 },
        { currency: 'USD', orders: 51, paid_cents: 4_000_009_700, refunded_cents: 0 },
      ])
      expect(detail?.generationStats.sort((a, b) => a.status.localeCompare(b.status))).toEqual([
        { status: 'failed', n: 26, credits: 78 }, { status: 'queued', n: 1, credits: 10 }, { status: 'succeeded', n: 26, credits: 52 },
      ])
      expect(detail?.audit).toHaveLength(50)
      expect(detail?.audit[0]).toMatchObject({ id: 'audit-50', admin_email: 'admin@example.com', detail: '{"i":50}' })
      expect(detail?.audit[1].admin_email).toBeNull()
      expect(detail?.audit[49].id).toBe('audit-1')
      expect(detail?.subscriptions).toHaveLength(10)
      expect(detail?.subscriptions[0]).toMatchObject({ id: 'subscription-10', user_id: 'u' })
      expect(detail?.subscriptions[9].id).toBe('subscription-1')
    } finally { await h.close() }
  })
  it('并发普通读取的真实错误保留任一实际驱动对象及stack，不吞成空详情', async () => {
    const h = await setup()
    try {
      await h.database.execute('ALTER TABLE orders RENAME TO missing_orders')
      const originals: unknown[] = []
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'all' || key === 'first') return async (...args: unknown[]) => {
            try { return await Reflect.apply(Reflect.get(target, key), target, args) } catch (error) { originals.push(error); throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1AdminUserQueryStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        return Reflect.get(target, key)
      } })) : createPostgresAdminUserQueryStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { originals.push(error); throw error }
      } })
      const error = await store.findUserDetail('u').catch((failure: unknown) => failure)
      expect(originals).toContain(error)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).stack).toContain('orders')
    } finally { await h.close() }
  })
})
