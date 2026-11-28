import { expect, it } from 'vitest'
import { createD1BillingQueryStore, createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createBusinessHarness } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'

/** 只读能力使用明确的查询种子；这里不模拟任何支付或入账流程。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  for (const id of ['owner', 'other']) await h.seed({ userId: id, orderId: `${id}-order`, generationId: `${id}-generation` })
  const store = h.d1 ? createD1BillingQueryStore(h.d1) : createPostgresBillingQueryStore(h.pool!)
  const p = (index: number) => backend === 'd1' ? '?' : `$${index}`
  return { ...h, store, p }
}

it('真实已有流水不会被当作空账单', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await h.database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at)
      VALUES ('ledger','owner',10,'purchase','order:order',?)`, [NOW])
    expect(await createD1BillingQueryStore(h.d1!).listLedger('owner', 10, 0)).toEqual([
      { id: 'ledger', delta: 10, reason: 'purchase', ref_id: null, note: null, created_at: NOW },
    ])
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} 流水和订单分页按时间及id稳定倒序，只能定位本人数据`, async () => {
    const h = await setup(backend)
    try {
      for (const [id, userId, createdAt] of [['a', 'owner', NOW], ['b', 'owner', NOW],
        ['old', 'owner', '2034-01-01'], ['foreign', 'other', '2036-01-01']]) {
        await h.database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,note,idempotency_key,created_at)
          VALUES (${h.p(1)},${h.p(2)},10,'purchase','ref','note',${h.p(3)},${h.p(4)})`, [id, userId, `test:${id}`, createdAt])
        await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
          VALUES (${h.p(1)},${h.p(2)},'mock','starter',10,100,'USD',${h.p(3)},${h.p(4)})`, [id, userId, createdAt, createdAt])
      }
      expect(await h.store.listLedger('owner', 1, 0)).toEqual([
        { id: 'b', delta: 10, reason: 'purchase', ref_id: 'ref', note: 'note', created_at: NOW },
      ])
      expect((await h.store.listLedger('owner', 1, 1)).map(row => row.id)).toEqual(['a'])
      expect(await h.store.listLedger('owner', 1, 9)).toEqual([])
      expect((await h.store.listOrders('owner', 1, 0)).map(row => row.id)).toEqual(['b'])
      const page = await h.store.listOrders('owner', 1, 1)
      expect(page[0]).toMatchObject({ id: 'a', user_id: 'owner', provider: 'mock', amount_cents: 100 })
      expect(await h.store.findOrder('a', 'owner')).toEqual(page[0])
      expect(await h.store.findOrder('foreign', 'owner')).toBeNull()
      expect(await h.store.findOrder('missing', 'owner')).toBeNull()
      expect(await h.store.listOrders('owner', 1, 9)).toEqual([])
      expect(await h.store.balance('owner')).toBe(0)
      await h.database.execute("UPDATE users SET credits=37 WHERE id='owner'")
      expect(await h.store.balance('owner')).toBe(37)
      expect(await h.store.balance('other')).toBe(0)
      expect(await h.store.balance('missing')).toBeNull()
    } finally { await h.close() }
  })

  it(`${backend} 到期聚合返回数字和camelCase，严格排除到期/永久/空批次并只取前五组`, async () => {
    const h = await setup(backend)
    try {
      const rows: [string, string, number, string | null][] = [
        ['first-a', 'owner', 2_000_000_000, '2035-01-02'], ['first-b', 'owner', 2_000_000_000, '2035-01-02'],
        ['other', 'other', 1, '2035-01-02'], ['exact', 'owner', 1, NOW],
        ['past', 'owner', 1, '2034-01-01'], ['forever', 'owner', 1, null], ['zero', 'owner', 0, '2035-01-02'],
      ]
      for (let day = 3; day <= 7; day++) rows.push([`day-${day}`, 'owner', day, `2035-01-0${day}`])
      for (const [id, userId, remaining, expiry] of rows) await h.database.execute(`INSERT INTO credit_grants
        (id,user_id,source,amount,remaining,expires_at,created_at)
        VALUES (${h.p(1)},${h.p(2)},'purchase',${h.p(3)},${h.p(4)},${h.p(5)},${h.p(6)})`,
      [id, userId, Math.max(remaining, 1), remaining, expiry, NOW])
      expect(await h.store.listExpiring('owner', NOW)).toEqual([
        { credits: 4_000_000_000, expiresAt: '2035-01-02' },
        ...[3, 4, 5, 6].map(day => ({ credits: day, expiresAt: `2035-01-0${day}` })),
      ])
      expect(await h.store.listExpiring('missing', NOW)).toEqual([])
    } finally { await h.close() }
  })

  it(`${backend} 订阅首单按时间及id升序，订阅与账户共同限定归属`, async () => {
    const h = await setup(backend)
    try {
      for (const [id, userId, subscriptionId, createdAt] of [
        ['a', 'owner', 'sub', NOW], ['b', 'owner', 'sub', NOW],
        ['z', 'owner', 'sub', '2034-01-01'], ['y', 'owner', 'sub', '2034-01-01'],
        ['foreign', 'other', 'sub', '2030-01-01'], ['elsewhere', 'owner', 'another', '2030-01-01'],
      ]) await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,
        subscription_id,created_at,updated_at) VALUES (${h.p(1)},${h.p(2)},'mock','starter',10,100,'USD',${h.p(3)},${h.p(4)},${h.p(5)})`,
      [id, userId, subscriptionId, createdAt, createdAt])
      expect(await h.store.firstSubscriptionOrderId('sub', 'owner')).toBe('y')
      expect(await h.store.firstSubscriptionOrderId('another', 'other')).toBeNull()
      expect(await h.store.firstSubscriptionOrderId('missing', 'owner')).toBeNull()
    } finally { await h.close() }
  })

  it(`${backend} 未知原生数据库错误保留原对象与堆栈，不能当空账单`, async () => {
    const h = await setup(backend)
    let original: unknown
    try {
      // 删除测试独占表，让真实数据库执行 SELECT 时产生错误；代理仅观测驱动原对象。
      await h.database.execute('DROP TABLE credit_ledger')
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'all') return async () => {
            try { return await target.all() } catch (error) { original = error; throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1BillingQueryStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        return Reflect.get(target, key)
      } })) : createPostgresBillingQueryStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } })
      const error = await store.listLedger('owner', 10, 0).catch((cause: unknown) => cause)
      expect(original).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect(error).toHaveProperty('stack', expect.any(String))
    } finally { await h.close() }
  })
}
