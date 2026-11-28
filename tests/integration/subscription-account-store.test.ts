import { describe, expect, it } from 'vitest'
import { createD1SubscriptionAccountStore, createPostgresSubscriptionAccountStore } from '../../src/server/platform/database/subscription-account-store'
import { createD1BillingQueryStore, createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T01:00:00.000Z'

/** 各场景独占真实数据库，只有驱动故障观测允许包装。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'u', orderId: 'o', generationId: 'g' })
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,created_at,updated_at)
    VALUES ('s','u','mock','provider-s','monthly','month',10,100,'USD','active','${now}','${now}')`)
  let original: unknown
  // 只记录真实驱动抛出的对象，不分类或替换领域结果。
  const capture = async <T>(work: () => Promise<T>) => {
    try { return await work() } catch (error) { original = error; throw error }
  }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
    if (key === 'prepare') return (sql: string) => {
      const statement = target.prepare(sql)
      return new Proxy(statement, { get(prepared, property) {
        if (property === 'bind') return (...args: unknown[]) => {
          const bound = prepared.bind(...args)
          return new Proxy(bound, { get(command, method) {
            if (method === 'first') return <T>() => capture(() => command.first<T>())
            const value = Reflect.get(command, method)
            return typeof value === 'function' ? value.bind(command) : value
          } })
        }
        const value = Reflect.get(prepared, property)
        return typeof value === 'function' ? value.bind(prepared) : value
      } })
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const store = d1 ? createD1SubscriptionAccountStore(d1) : createPostgresSubscriptionAccountStore({
    query(sql, args) { return capture(() => h.pool!.query(sql, args)) },
  })
  return { ...h, store, error: () => original }
}

describe.each(['d1', 'postgres'] as const)('%s 本人订阅原生能力', (backend) => {
  it('读取本人最新和有效订阅，其他用户及缺失账户没有结果', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.latest('u')).toMatchObject({ id: 's', cancel_at_period_end: 0 })
      expect(await h.store.live('u', now)).toMatchObject({ id: 's' })
      expect(await h.store.latest('other')).toBeNull()
      expect(await h.store.live('other', now)).toBeNull()
    } finally { await h.close() }
  })

  it('latest 包含终态，live 仅返回有效记录；同刻按 id 倒序确定赢家', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,
        credits_per_month,amount_cents,currency,status,created_at,updated_at)
        SELECT 'z',user_id,provider,'provider-z',plan_id,interval,credits_per_month,amount_cents,currency,
        'expired',created_at,updated_at FROM subscriptions WHERE id='s'`)
      expect(await h.store.latest('u')).toMatchObject({ id: 'z', status: 'expired' })
      expect(await h.store.live('u', now)).toMatchObject({ id: 's' })
      await h.database.execute("UPDATE subscriptions SET status='active' WHERE id='z'")
      expect(await h.store.live('u', now)).toMatchObject({ id: 'z' })
      await h.database.execute("UPDATE subscriptions SET created_at='2026-10-26' WHERE id='z'")
      expect(await h.store.latest('u')).toMatchObject({ id: 's' })
    } finally { await h.close() }
  })

  it.each([
    ['active', 0, null, true],
    ['past_due', 0, null, true],
    ['canceled', 0, null, false],
    ['expired', 0, null, false],
    ['active', 1, '2026-10-27T00:59:59.999Z', false],
    ['active', 1, now, true],
    ['past_due', 1, '2026-10-27T01:00:00.001Z', true],
    ['active', 1, null, false],
    ['active', 0, '2026-10-26', true],
  ] as const)('live 三值逻辑 %s / cancel=%s / end=%s', async (status, cancel, end, expected) => {
    const h = await setup(backend)
    try {
      await h.database.execute(`UPDATE subscriptions SET status='${status}',cancel_at_period_end=${cancel},
        current_period_end=${end === null ? 'NULL' : `'${end}'`}`)
      expect(Boolean(await h.store.live('u', now))).toBe(expected)
    } finally { await h.close() }
  })

  it('取消与恢复重复稳定，时间同批更新，非本人及缺失不写入', async () => {
    const h = await setup(backend)
    try {
      const command = { subscriptionId: 's', userId: 'u', cancel: true, now }
      expect(await h.store.setCancel({ ...command, userId: 'other' })).toBeNull()
      expect(await h.store.setCancel({ ...command, subscriptionId: 'missing' })).toBeNull()
      expect(await h.store.latest('u')).toMatchObject({ cancel_at_period_end: 0, state_at: null })
      for (const cancel of [true, true, false, false]) {
        const result = await h.store.setCancel({ ...command, cancel })
        expect(result).toMatchObject({ id: 's', user_id: 'u', cancel_at_period_end: cancel ? 1 : 0, state_at: now, updated_at: now })
        expect(await h.store.latest('u')).toEqual(result)
      }
    } finally { await h.close() }
  })

  it('首单直接复用 billing 查询，按时间和 id 排序且限定本人', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE orders SET subscription_id='s'")
      await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at,subscription_id)
        SELECT 'a',user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at,subscription_id FROM orders WHERE id='o'`)
      const billing = h.d1 ? createD1BillingQueryStore(h.d1) : createPostgresBillingQueryStore(h.pool!)
      expect(await billing.firstSubscriptionOrderId('s', 'u')).toBe('a')
      expect(await billing.firstSubscriptionOrderId('s', 'other')).toBeNull()
      expect(await billing.firstSubscriptionOrderId('missing', 'u')).toBeNull()
    } finally { await h.close() }
  })

  it.each(['check', 'unique'])('未知真实 %s 原对象和堆栈上抛，所有状态字段回滚', async (kind) => {
    const h = await setup(backend)
    try {
      const before = await h.store.latest('u')
      await h.database.execute(kind === 'check'
        ? 'CREATE TABLE unrelated(value INTEGER CONSTRAINT subscription_unknown CHECK(value=1))'
        : 'CREATE TABLE unrelated(value INTEGER UNIQUE)')
      if (kind === 'unique') await h.database.execute('INSERT INTO unrelated VALUES(0)')
      if (h.d1) {
        await h.database.execute('CREATE TRIGGER subscription_fault AFTER UPDATE ON subscriptions BEGIN INSERT INTO unrelated VALUES(0); END')
      } else {
        await h.database.execute(`CREATE FUNCTION subscription_fault() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO unrelated VALUES(0); RETURN NEW; END; $$`)
        await h.database.execute('CREATE TRIGGER subscription_fault AFTER UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION subscription_fault()')
      }
      const error = await h.store.setCancel({ subscriptionId: 's', userId: 'u', cancel: true, now }).catch((failure: unknown) => failure)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(h.error())
      expect(error).toHaveProperty('stack')
      expect(await h.store.latest('u')).toEqual(before)
    } finally { await h.close() }
  })

})
