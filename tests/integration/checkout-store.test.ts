import { expect, it } from 'vitest'
import type { PendingCheckoutCommand } from '../../src/server/checkout-store'
import { createD1CheckoutStore, createPostgresCheckoutStore } from '../../src/server/platform/database/checkout-store'
import { createBusinessHarness } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'
const command: PendingCheckoutCommand = { id: 'checkout', userId: 'buyer', provider: 'mock', packageId: 'server-package',
  credits: 37, amountCents: 1200, currency: 'USD', source: 'search', medium: 'organic', campaign: 'campaign',
  country: 'CN', device: 'mobile', attribution: '{"last":{"utm_source":"search"}}', now: NOW }

/** 每个用例独占真实数据库；无需支付商或模拟入账能力。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'buyer', orderId: 'existing', generationId: 'generation' })
  const store = h.d1 ? createD1CheckoutStore(h.d1) : createPostgresCheckoutStore(h.pool!)
  return { ...h, store }
}

it('创建能力实际保存服务器确定的待付订单', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed({ userId: 'buyer', orderId: 'existing', generationId: 'generation' })
    await createD1CheckoutStore(h.d1!).createPending(command)
    expect(await h.database.first("SELECT id,status,credits FROM orders WHERE id='checkout'"))
      .toEqual({ id: 'checkout', status: 'pending', credits: 37 })
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} 精确保留服务端价格、归因和null，订单重复不得覆盖已有数据`, async () => {
    const h = await setup(backend)
    try {
      await h.store.createPending(command)
      const row = await h.database.first("SELECT * FROM orders WHERE id='checkout'")
      expect(row).toMatchObject({ id: 'checkout', user_id: 'buyer', provider: 'mock', package_id: 'server-package',
        credits: 37, amount_cents: 1200, currency: 'USD', status: 'pending', source: 'search', medium: 'organic',
        campaign: 'campaign', country: 'CN', device: 'mobile', attribution: command.attribution,
        created_at: NOW, updated_at: NOW, provider_session_id: null })
      await expect(h.store.createPending({ ...command, amountCents: 1 })).rejects.toBeInstanceOf(Error)
      expect(await h.database.first("SELECT * FROM orders WHERE id='checkout'")).toEqual(row)
      await h.store.createPending({ ...command, id: 'nullable', source: null, medium: null, campaign: null,
        country: null, device: null, attribution: null })
      expect(await h.database.first("SELECT source,medium,campaign,country,device,attribution FROM orders WHERE id='nullable'"))
        .toEqual({ source: null, medium: null, campaign: null, country: null, device: null, attribution: null })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.first("SELECT credits FROM users WHERE id='buyer'")).toEqual({ credits: 0 })
    } finally { await h.close() }
  })

  it(`${backend} session和失败状态限定本人，失败只改变pending且不覆盖paid/refunded`, async () => {
    const h = await setup(backend)
    const identity = { orderId: 'checkout', userId: 'buyer', now: '2035-01-02T00:00:00.000Z' }
    try {
      await h.store.createPending(command)
      expect(await h.store.saveSession({ ...identity, userId: 'stranger', sessionId: 'wrong' })).toBe(false)
      expect(await h.store.markFailed({ ...identity, userId: 'stranger' })).toBe(false)
      expect(await h.store.saveSession({ ...identity, sessionId: 'session' })).toBe(true)
      expect(await h.database.first("SELECT provider_session_id,updated_at FROM orders WHERE id='checkout'"))
        .toEqual({ provider_session_id: 'session', updated_at: identity.now })
      expect(await h.store.markFailed(identity)).toBe(true)
      expect(await h.store.markFailed(identity)).toBe(false)
      expect(await h.database.first("SELECT status FROM orders WHERE id='checkout'")).toEqual({ status: 'failed' })
      for (const status of ['paid', 'refunded']) {
        await h.database.execute(`UPDATE orders SET status='${status}',updated_at='${NOW}' WHERE id='checkout'`)
        const before = await h.database.first("SELECT * FROM orders WHERE id='checkout'")
        expect(await h.store.markFailed(identity)).toBe(false)
        expect(await h.database.first("SELECT * FROM orders WHERE id='checkout'")).toEqual(before)
      }
      expect(await h.store.saveSession({ ...identity, orderId: 'missing', sessionId: 'unused' })).toBe(false)
      expect(await h.store.markFailed({ ...identity, orderId: 'missing' })).toBe(false)
    } finally { await h.close() }
  })

  it(`${backend} 合法语言只更新指定用户，缺失用户不写入`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2035-01-01')")
      expect(await h.store.rememberLocale('buyer', 'zh')).toBe(true)
      expect(await h.database.first("SELECT locale FROM users WHERE id='buyer'")).toEqual({ locale: 'zh' })
      expect(await h.store.rememberLocale('buyer', 'en')).toBe(true)
      expect(await h.database.first("SELECT locale FROM users WHERE id='buyer'")).toEqual({ locale: 'en' })
      expect(await h.database.first("SELECT locale FROM users WHERE id='other'")).toEqual({ locale: null })
      expect(await h.store.rememberLocale('missing', 'zh')).toBe(false)
    } finally { await h.close() }
  })

  it.each(['check', 'unique'] as const)(`${backend} 未知%s原对象传播，单语句失败无部分写入`, async kind => {
    const h = await setup(backend)
    let original: unknown
    try {
      await h.store.createPending(command)
      if (kind === 'check') {
        if (h.d1) await h.database.execute("CREATE TRIGGER reject_checkout AFTER UPDATE ON orders BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_checkout'); END")
        else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT unknown_checkout CHECK(provider_session_id IS NULL)")
      }
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'run') return async () => {
            try { return await target.run() } catch (error) { original = error; throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1CheckoutStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        return Reflect.get(target, key)
      } })) : createPostgresCheckoutStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } })
      const before = await h.database.query('SELECT * FROM orders ORDER BY id')
      const operation = kind === 'check' ? store.saveSession({ orderId: 'checkout', userId: 'buyer', now: NOW, sessionId: 'session' })
        : store.createPending({ ...command, amountCents: 1 })
      const error = await operation.catch((cause: unknown) => cause)
      expect(original).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect(error).toHaveProperty('stack', expect.any(String))
      expect(await h.database.query('SELECT * FROM orders ORDER BY id')).toEqual(before)
    } finally { await h.close() }
  })
}
