import { createWorkersReconcileDependencies } from '../../src/server/platform/workers-reconcile'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import * as payments from '../../src/server/payments'
import { reconcileOrder, reconcilePendingOrders, type ReconcileSweepDependencies } from '../../src/server/reconcile'
import { createD1ReconcileStore, createPostgresReconcileStore } from '../../src/server/platform/database/reconcile-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { PaidEvent, PaymentProvider } from '../../src/server/payments/types'
import type { OrderRow } from '../../src/server/types'
import { createBusinessHarness } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const NOW = Date.parse('2035-01-01T00:00:00.000Z')
const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const paid: PaidEvent = { kind: 'paid', eventId: 'lookup', eventType: 'paid', orderId: 'order',
  providerOrderId: 'session', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD',
  paidAmountCents: 100, productId: 'product', packageId: 'starter' }

/** 支付商是明确的网络边界fixture；认领、付款事件和账务均执行真实原生数据库。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  const fetchPaidEvent = vi.fn<NonNullable<PaymentProvider['fetchPaidEvent']>>(async () => null)
  const provider: PaymentProvider = { id: 'mock', fetchPaidEvent,
    createCheckout: async () => { throw new Error('Unused checkout') } }
  const deps: ReconcileSweepDependencies = {
    store: h.d1 ? createD1ReconcileStore(h.d1) : createPostgresReconcileStore(h.pool!),
    providerFor: () => provider,
    payment: { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'local.example', expectedProductId: () => 'product', referralCredits: async () => 0,
      notifyPaid: async () => {} },
  }
  const order = (await h.database.first<OrderRow>('SELECT * FROM orders'))!
  return { ...h, deps, provider, order, fetchPaidEvent }
}

it('Workers工厂入口认领后使用数据库最新session和package查单', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed({ userId: 'buyer', orderId: 'order', generationId: 'generation' })
    const stale = (await h.database.first<OrderRow>('SELECT * FROM orders'))!
    await h.database.execute("UPDATE orders SET package_id='fresh',provider_session_id='new-session'")
    const fetchPaidEvent = vi.fn(async () => null)
    vi.spyOn(payments, 'getOrderProvider').mockReturnValue({ id: 'mock', fetchPaidEvent,
      createCheckout: async () => { throw new Error('Unused checkout') } })
    expect(await reconcileOrder(createWorkersReconcileDependencies({ DB: h.d1! } as Env), stale)).toBe('unpaid')
    expect(fetchPaidEvent).toHaveBeenCalledWith({ id: 'order', packageId: 'fresh', providerSessionId: 'new-session' })
  } finally { vi.restoreAllMocks(); await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} 公开10秒并发只查一次，认领后使用fresh订单并原生节流`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE orders SET package_id='fresh',provider_session_id='new-session',provider='dodo'")
      const providerFor = vi.fn(() => h.provider)
      h.deps.providerFor = providerFor
      const results = await Promise.all([reconcileOrder(h.deps, h.order, { now: NOW, minIntervalMs: 10_000 }),
        reconcileOrder(h.deps, h.order, { now: NOW, minIntervalMs: 10_000 })])
      expect(results.sort()).toEqual(['throttled', 'unpaid'])
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(1)
      expect(h.fetchPaidEvent).toHaveBeenCalledWith({ id: 'order', packageId: 'fresh', providerSessionId: 'new-session' })
      expect(providerFor).toHaveBeenCalledWith('dodo')
    } finally { await h.close() }
  })

  it(`${backend} review和终态或不支持查单直接返回，后台默认0允许再次查`, async () => {
    const h = await setup(backend)
    try {
      expect(await reconcileOrder(h.deps, h.order, { now: NOW })).toBe('unpaid')
      expect(await reconcileOrder(h.deps, h.order, { now: NOW })).toBe('unpaid')
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(2)
      await processPaymentEvent(h.deps.payment, 'mock', { ...paid, paidAmountCents: 99 }, '{}')
      expect(await reconcileOrder(h.deps, h.order, { now: NOW + 1 })).toBe('review')
      expect(await reconcileOrder(h.deps, { ...h.order, status: 'paid' })).toBe('skipped')
      expect(await reconcileOrder(h.deps, { ...h.order, status: 'refunded' })).toBe('skipped')
      h.deps.providerFor = () => null
      expect(await reconcileOrder(h.deps, h.order)).toBe('skipped')
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })

  it(`${backend} 查到付款与迟到webhook并发只入账一次，原始事件payload保持`, async () => {
    const h = await setup(backend)
    try {
      const raw = { lookup: ['unchanged', 1] }
      let release!: () => void
      let entered!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { entered = resolve })
      h.fetchPaidEvent.mockImplementation(async () => { entered(); await gate; return { event: paid, raw } })
      const lookup = reconcileOrder(h.deps, h.order, { now: NOW })
      await started
      const webhook = processPaymentEvent(h.deps.payment, 'mock', { ...paid, eventId: 'webhook' }, '{"webhook":true}')
      release()
      const results = await Promise.all([
        lookup, webhook,
      ])
      expect(results.some(value => value === 'processed' || typeof value === 'object' && value.status === 'processed')).toBe(true)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query("SELECT idempotency_key FROM credit_ledger WHERE reason='purchase'"))
        .toEqual([{ idempotency_key: 'order:order' }])
      expect(h.fetchPaidEvent).toHaveBeenCalledTimes(1)
      expect(await h.database.first("SELECT payload FROM payment_events WHERE event_id='lookup'"))
        .toEqual({ payload: JSON.stringify(raw) })
    } finally { await h.close() }
  })

  it(`${backend} 查单外部错误原样抛出且保留认领时间`, async () => {
    const h = await setup(backend)
    try {
      const failure = new Error('Provider disconnected', { cause: new Error('Network failed') })
      h.fetchPaidEvent.mockRejectedValue(failure)
      await expect(reconcileOrder(h.deps, h.order, { now: NOW })).rejects.toBe(failure)
      expect(failure.stack).toContain('Provider disconnected')
      expect(await h.database.first('SELECT last_reconciled_at FROM orders'))
        .toEqual({ last_reconciled_at: new Date(NOW).toISOString() })
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'pending' })
    } finally { await h.close() }
  })

  it(`${backend} 原生付款提交失败保留原对象并回滚账务，不撤销外部查单认领`, async () => {
    const h = await setup(backend)
    try {
      h.fetchPaidEvent.mockResolvedValue({ event: paid, raw: { original: true } })
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_reconcile BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT,'unknown_reconcile_check'); END")
      else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT unknown_reconcile_check CHECK(status<>'paid')")
      const commit = h.deps.payment.store.commit
      let original: unknown
      h.deps.payment.store.commit = async command => {
        try { return await commit(command) } catch (error) { original = error; throw error }
      }
      const error = await reconcileOrder(h.deps, h.order, { now: NOW }).catch((cause: unknown) => cause)
      expect(original).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect(error).toHaveProperty('stack', expect.any(String))
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.database.first('SELECT last_reconciled_at FROM orders')).toEqual({ last_reconciled_at: new Date(NOW).toISOString() })
    } finally { await h.close() }
  })
}

/** 每单由真实订单schema建立；查单付款仍只走原processPaymentEvent。 */
async function sweepOrder(h: Awaited<ReturnType<typeof setup>>, id: string, age: number,
  patch: { userId?: string; lastAge?: number | null; status?: string; session?: string | null } = {}) {
  const values = [id, patch.userId ?? 'buyer', 'mock', 'starter', 10, 100, 'USD',
    new Date(NOW - age).toISOString(), new Date(NOW - age).toISOString(),
    patch.session === undefined ? `session:${id}` : patch.session,
    patch.lastAge === undefined || patch.lastAge === null ? null : new Date(NOW - patch.lastAge).toISOString(), patch.status ?? 'pending']
  const markers = values.map((_, index) => h.d1 ? '?' : `$${index + 1}`).join(',')
  await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,
    created_at,updated_at,provider_session_id,last_reconciled_at,status) VALUES (${markers})`, values)
}
/** 十八表只允许本轮订单认领及实际付款副作用，不用actual回填期望。 */
async function sweepSnapshot(h: Awaited<ReturnType<typeof setup>>): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
const MINUTE = 60_000
for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend} sweep时间窗/指数边界/人工复核/终态和本人范围，候选读取零写`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.test','2035')")
      await sweepOrder(h, 'young', 10 * MINUTE - 1)
      await sweepOrder(h, 'minimum', 10 * MINUTE)
      await sweepOrder(h, 'maximum', 24 * 60 * MINUTE)
      await sweepOrder(h, 'just-inside', 24 * 60 * MINUTE - 1)
      await sweepOrder(h, 'double', 60 * MINUTE, { lastAge: 30 * MINUTE })
      await sweepOrder(h, 'before-double', 60 * MINUTE, { lastAge: 30 * MINUTE - 1 })
      await sweepOrder(h, 'missing-session', 20 * MINUTE, { session: null })
      await sweepOrder(h, 'bad-last', 20 * MINUTE)
      await h.database.execute("UPDATE orders SET last_reconciled_at='invalid' WHERE id='bad-last'")
      for (const status of ['paid', 'refunded', 'failed', 'canceled']) await sweepOrder(h, status, 20 * MINUTE, { status })
      await sweepOrder(h, 'other-order', 20 * MINUTE, { userId: 'other' })
      await sweepOrder(h, 'review', 20 * MINUTE)
      await processPaymentEvent(h.deps.payment, 'mock', { ...paid, orderId: 'review', eventId: 'review-event', paidAmountCents: 99 }, '{}')
      const before = await sweepSnapshot(h)
      const scan = (userId?: string) => h.deps.store.scanDue({ now: new Date(NOW).toISOString(), userId })
      expect((await scan('buyer')).map(row => row.id)).toEqual(['just-inside', 'double', 'minimum'])
      expect((await scan()).map(row => row.id)).toEqual(['just-inside', 'double', 'other-order', 'minimum'])
      expect(await scan("buyer' OR 1=1 --")).toEqual([])
      expect(await sweepSnapshot(h)).toEqual(before)
      expect(Object.keys(before)).toHaveLength(18)
    } finally { await h.close() }
  })

  it(`${backend} 特殊字符本人身份精确绑定，空session仍按旧非NULL规则选中`, async () => {
    const h = await setup(backend), userId = "buyer' OR 1=1 --😀"
    try {
      await h.database.execute(h.d1 ? 'INSERT INTO users(id,email,created_at) VALUES (?,?,?)'
        : 'INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)', [userId, 'quoted@example.test', '2035'])
      await sweepOrder(h, 'quoted', 20 * MINUTE, { userId, session: '' })
      await sweepOrder(h, 'ordinary', 30 * MINUTE)
      const before = await sweepSnapshot(h)
      expect((await h.deps.store.scanDue({ now: new Date(NOW).toISOString(), userId })).map(row => row.id)).toEqual(['quoted'])
      expect((await h.deps.store.scanDue({ now: new Date(NOW).toISOString(), userId: 'buyer' })).map(row => row.id)).toEqual(['ordinary'])
      expect(await sweepSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  })

  it(`${backend} sweep最多最老10个，无候选不触发provider或写表`, async () => {
    const h = await setup(backend)
    try {
      for (let index = 0; index < 12; index++) await sweepOrder(h, `batch-${index}`, (30 - index) * MINUTE)
      const before = await sweepSnapshot(h)
      expect((await h.deps.store.scanDue({ now: new Date(NOW).toISOString(), userId: 'buyer' })).map(row => row.id))
        .toEqual(Array.from({ length: 10 }, (_, index) => `batch-${index}`))
      expect(await sweepSnapshot(h)).toEqual(before)
      expect(await reconcilePendingOrders(h.deps, { now: NOW, userId: 'missing' })).toEqual({ checked: 0 })
      expect(h.fetchPaidEvent).not.toHaveBeenCalled()
      expect(await sweepSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  })

  it(`${backend} sweep真实HTTP逐单故障隔离、付款三账和迟到webhook同键幂等`, async () => {
    const h = await setup(backend), requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(request.url!)
      response.setHeader('content-type', 'application/json')
      if (request.url === '/lookup/network-error') { response.statusCode = 503; response.end('{"error":"fixture"}'); return }
      response.end(JSON.stringify(request.url === '/lookup/paid-order' ? { event: { ...paid, orderId: 'paid-order' }, raw: { frozen: 'HTTP receipt' } } : null))
    })
    try {
      server.listen(0, '127.0.0.1'); await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected isolated HTTP listener')
      await sweepOrder(h, 'network-error', 30 * MINUTE)
      await sweepOrder(h, 'paid-order', 20 * MINUTE)
      const transportFailure = new Error('Fixture lookup HTTP 503')
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      h.provider.fetchPaidEvent = async order => {
        const response = await fetch(`http://127.0.0.1:${address.port}/lookup/${order.id}`)
        if (!response.ok) throw transportFailure
        return response.json() as ReturnType<NonNullable<PaymentProvider['fetchPaidEvent']>>
      }
      const before = await sweepSnapshot(h)
      expect(await reconcilePendingOrders(h.deps, { now: NOW, userId: 'buyer' })).toEqual({ checked: 2, error: 1, processed: 1 })
      expect(logged).toHaveBeenCalledExactlyOnceWith('order reconcile failed', 'network-error', transportFailure)
      expect(requests).toEqual(['/lookup/network-error', '/lookup/paid-order'])
      expect(await h.read({ ...seed, orderId: 'paid-order' })).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      const after = await sweepSnapshot(h)
      expect(after.orders.find(row => row.id === 'network-error')).toEqual({ ...before.orders.find(row => row.id === 'network-error'), last_reconciled_at: new Date(NOW).toISOString() })
      for (const table of Object.keys(before).filter(table => !['orders', 'payment_events', 'users', 'credit_ledger', 'credit_grants'].includes(table))) expect(after[table]).toEqual(before[table])
      expect(await processPaymentEvent(h.deps.payment, 'mock', { ...paid, orderId: 'paid-order', eventId: 'late-webhook' }, '{}')).toMatchObject({ status: 'duplicate' })
      expect(await h.read({ ...seed, orderId: 'paid-order' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.database.query("SELECT idempotency_key FROM credit_ledger WHERE reason='purchase'"))
        .toEqual([{ idempotency_key: 'order:paid-order' }])
      expect(await h.database.first("SELECT payload FROM payment_events WHERE event_id='lookup'"))
        .toEqual({ payload: '{"frozen":"HTTP receipt"}' })
      expect(after.orders.find(row => row.id === 'order')).toEqual(before.orders.find(row => row.id === 'order'))
      expect(await reconcilePendingOrders(h.deps, { now: NOW, userId: 'buyer' })).toEqual({ checked: 0 })
      expect(requests).toEqual(['/lookup/network-error', '/lookup/paid-order'])
    } finally {
      vi.restoreAllMocks()
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      try { await closed } finally { await h.close() }
    }
  })

  it(`${backend} sweep候选SELECT原driver故障不计单笔error或转换空页`, async () => {
    const h = await setup(backend)
    try {
      const before = await sweepSnapshot(h)
      await h.database.execute('ALTER TABLE orders RENAME TO broken_sweep_orders')
      const observed = observeRecoveryDriver(h)
      const store = observed.native.d1 ? createD1ReconcileStore(observed.native.d1) : createPostgresReconcileStore(observed.native.pool!)
      let failure: unknown
      try { await reconcilePendingOrders({ ...h.deps, store }, { now: NOW }) } catch (error) { failure = error }
      finally { await h.database.execute('ALTER TABLE broken_sweep_orders RENAME TO orders') }
      expect(observed.errors).toHaveLength(1)
      expect(failure).toBeInstanceOf(Error); expect(failure).toBe(observed.errors[0]!.error)
      expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0]!.stack)
      expect(observed.errors[0]!.stack).toBeTruthy()
      expect(h.fetchPaidEvent).not.toHaveBeenCalled()
      expect(await sweepSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
}

it('默认Workers sweep仍装配同一真实D1候选/认领/付款服务', async () => {
  const h = await setup('d1')
  try {
    await sweepOrder(h, 'default-unpaid', 20 * MINUTE)
    vi.spyOn(payments, 'getOrderProvider').mockReturnValue(h.provider)
    expect(await reconcilePendingOrders(createWorkersReconcileDependencies({ DB: h.d1! } as Env), { now: NOW, userId: 'buyer' })).toEqual({ checked: 1, unpaid: 1 })
    expect(h.fetchPaidEvent).toHaveBeenCalledExactlyOnceWith({ id: 'default-unpaid', packageId: 'starter', providerSessionId: 'session:default-unpaid' })
  } finally { vi.restoreAllMocks(); await h.close() }
})
