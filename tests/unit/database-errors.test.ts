import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCheckViolation, isCreditAllocationConflict, isLedgerIdempotencyConflict, isPaymentEventConflict } from '#/server/platform/database/errors'
import { ledgerStatements } from '#/server/credits'
import type { OrderRow } from '#/server/types'
import { processOneTimePayment } from '#/server/order-payment'
import { createPaymentStore } from '#/server/platform/database/payment-store'
import { processWorkersPaymentEvent as processPaymentEvent, refundOrder } from '#/server/platform/workers-payment-events'
import type { PaidEvent } from '#/server/payments/types'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

// 在真实 SQLite 事务中制造约束失败，验证支付公共入口不会把未知故障记作重复入账。
describe('支付约束错误边界', () => {
  let sqlite: DatabaseSync
  let db: D1Database
  let env: Env
  const event: PaidEvent = {
    kind: 'paid', eventId: 'evt', eventType: 'paid', orderId: 'ord',
    providerOrderId: null, providerPaymentId: null, paidAmount: '9.90',
    paidCurrency: 'USD', paidAmountCents: 990,
  }
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    db = d1Shim(sqlite) as unknown as D1Database
    env = { DB: db, KV: kvShim() } as unknown as Env
    sqlite.exec(`INSERT INTO users (id, email, credits, created_at) VALUES ('u', 'u@example.com', 0, '2026-01-01');
      INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
      VALUES ('ord', 'u', 'mock', 'starter', 20, 990, 'USD', 'pending', '2026-01-01', '2026-01-01')`)
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

  it('付款与失败记录同时故障时保留主错误，并记录次生错误及业务身份', async () => {
    const original = new Error('payment unavailable'), secondary = new Error('failure record unavailable')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = createPaymentStore({ backend: 'd1', database: db })
    store.commit = async () => { throw original }
    store.recordFailure = async () => { throw secondary }
    await expect(processOneTimePayment({ store, siteDomain: 'local.example', expectedProductId: () => null,
      referralCredits: async () => 0, notifyPaid: async () => {},
    }, 'mock', event, '{}')).rejects.toBe(original)
    expect(log).toHaveBeenCalledWith('Payment failure record failed', { provider: 'mock', eventId: 'evt', orderId: 'ord' }, secondary)
    expect(secondary.stack).toBeTruthy()
    expect(sqlite.prepare('SELECT status FROM orders').get()).toMatchObject({ status: 'pending' })
  })

  it('仅流水幂等键重复可作为 duplicate，账务批次回滚', async () => {
    sqlite.exec(`INSERT INTO credit_ledger (id, user_id, delta, reason, idempotency_key, created_at)
      VALUES ('ledger', 'u', 20, 'purchase', 'order:ord', '2026-01-01')`)
    await expect(processPaymentEvent(env, 'mock', event, '{}')).resolves.toMatchObject({ status: 'duplicate' })
    expect(sqlite.prepare('SELECT count(*) AS count FROM credit_grants').get()).toMatchObject({ count: 0 })
  })

  it('本单完整采购流水存在时 pending 订单也按重放处理', async () => {
    await db.batch(ledgerStatements(db, { userId: 'u', delta: 20, reason: 'purchase', refId: 'ord', idempotencyKey: 'order:ord' }))
    await expect(processPaymentEvent(env, 'mock', event, '{}')).resolves.toMatchObject({ status: 'duplicate' })
    expect(sqlite.prepare('SELECT count(*) AS count FROM credit_grants').get()).toMatchObject({ count: 1 })
  })

  it.each([
    ['other', 20, 'purchase', 'ord'], ['u', 20, 'purchase', 'different'],
    ['u', 20, 'referral', 'ord'], ['u', 19, 'purchase', 'ord'],
  ])('相同订单键但身份不符不能吞掉唯一冲突：%s %s %s %s', async (user, delta, reason, ref) => {
    sqlite.exec("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2026-01-01')")
    sqlite.prepare(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,created_at)
      VALUES ('ledger',?,?,?,?, 'order:ord','2026-01-01')`).run(user, delta, reason, ref)
    await expect(processPaymentEvent(env, 'mock', event, '{}')).rejects.toThrow('UNIQUE constraint failed: credit_ledger.idempotency_key')
    expect(sqlite.prepare('SELECT count(*) AS count FROM credit_grants').get()).toMatchObject({ count: 0 })
    expect(sqlite.prepare('SELECT status FROM payment_events').get()).toMatchObject({ status: 'failed' })
  })

  it('邀请流水键冲突不能冒充买家采购重放', async () => {
    sqlite.exec(`INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at)
      VALUES ('referral','u',10,'referral','referral:ord','2026-01-01');
      CREATE TRIGGER reject_paid BEFORE UPDATE OF status ON orders BEGIN
        INSERT INTO credit_ledger(id,user_id,delta,reason,idempotency_key,created_at)
        VALUES ('conflicting','u',10,'referral','referral:ord','2026-01-01'); END`)
    await expect(processPaymentEvent(env, 'mock', event, '{}')).rejects.toThrow('UNIQUE constraint failed: credit_ledger.idempotency_key')
    expect(sqlite.prepare('SELECT count(*) AS count FROM credit_grants').get()).toMatchObject({ count: 0 })
    expect(sqlite.prepare('SELECT status FROM orders').get()).toMatchObject({ status: 'pending' })
  })

  it('采购流水探测故障保留原始冲突对象和堆栈', async () => {
    const store = createPaymentStore({ backend: 'd1', database: db })
    const original = new Error('UNIQUE constraint failed: credit_ledger.idempotency_key')
    store.commit = async () => { throw original }
    store.hasPurchase = async () => { throw new Error('probe unavailable') }
    await expect(processOneTimePayment({ store, siteDomain: 'local.example', expectedProductId: () => null,
      referralCredits: async () => 0, notifyPaid: async () => {},
    }, 'mock', event, '{}')).rejects.toBe(original)
    expect(original.stack).toContain('UNIQUE constraint failed')
  })

  it('没有已完成流水的分配冲突必须原样抛出，不能当作重复退款', async () => {
    await db.batch(ledgerStatements(db, { userId: 'u', delta: 20, reason: 'purchase', refId: 'ord', idempotencyKey: 'order:ord' }))
    sqlite.exec("UPDATE orders SET status = 'paid', paid_amount_cents = 990 WHERE id = 'ord'")
    const order = sqlite.prepare('SELECT * FROM orders WHERE id = ?').get('ord') as unknown as OrderRow
    const key = 'order_refund:ord:fixed'
    sqlite.prepare(`INSERT INTO credit_allocations (ledger_key, grant_id, amount)
      SELECT ?, id, 1 FROM credit_grants WHERE user_id = 'u'`).run(key)
    await expect(refundOrder(db, order, { refundKey: 'fixed', amountCents: 495, note: 'test' }))
      .rejects.toThrow('UNIQUE constraint failed: credit_allocations.ledger_key, credit_allocations.grant_id')
    expect(sqlite.prepare('SELECT credits FROM users WHERE id = ?').get('u')).toMatchObject({ credits: 20 })
    expect(sqlite.prepare('SELECT refunded_credits FROM orders WHERE id = ?').get('ord')).toMatchObject({ refunded_credits: 0 })
  })

  it.each([
    ["INSERT INTO users (id, email, created_at) VALUES ('other', 'u@example.com', '2026-01-01')", 'UNIQUE constraint failed: users.email'],
    ['INSERT INTO credit_guard (ok) VALUES (0)', 'CHECK constraint failed'],
  ])('未知约束错误向上抛出并完整回滚：%s', async (statement, message) => {
    sqlite.exec(`CREATE TRIGGER reject_paid BEFORE UPDATE OF status ON orders BEGIN ${statement}; END`)
    const error = await processPaymentEvent(env, 'mock', event, '{}').catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(Error)
    expect(error).toHaveProperty('message', expect.stringContaining(message))
    expect(error).toHaveProperty('stack', expect.stringContaining('Error'))
    expect(sqlite.prepare('SELECT credits FROM users WHERE id = ?').get('u')).toMatchObject({ credits: 0 })
    expect(sqlite.prepare('SELECT status FROM orders WHERE id = ?').get('ord')).toMatchObject({ status: 'pending' })
    expect(sqlite.prepare('SELECT count(*) AS count FROM credit_ledger').get()).toMatchObject({ count: 0 })
    expect(sqlite.prepare('SELECT status FROM payment_events').get()).toMatchObject({ status: 'failed' })
  })
})

// PostgreSQL 此处仅验证结构化协议边界；真实并发与事务由独立 PostgreSQL 套件验证。
describe('数据库约束身份', () => {
  it('D1 精确消息和 PostgreSQL 精确流水约束可识别', () => {
    expect(isLedgerIdempotencyConflict(new Error('D1_ERROR: UNIQUE constraint failed: credit_ledger.idempotency_key: SQLITE_CONSTRAINT'))).toBe(true)
    expect(isLedgerIdempotencyConflict({ code: '23505', table: 'credit_ledger', constraint: 'credit_ledger_idempotency_key_key' })).toBe(true)
  })
  it.each([
    { code: '23505', table: 'users', constraint: 'credit_ledger_idempotency_key_key' },
    { code: '23514', table: 'credit_ledger', constraint: 'credit_ledger_idempotency_key_key' },
    { code: '23505', table: 'credit_ledger', constraint: 'credit_ledger_pkey' },
    new Error('UNIQUE constraint failed: credit_ledger.idempotency_key, credit_ledger.user_id'),
    new Error('unexpected: UNIQUE constraint failed: credit_ledger.idempotency_key'),
    null,
  ])('未知错误不分类、不改写原始错误：%j', (error) => {
    expect(isLedgerIdempotencyConflict(error)).toBe(false)
  })
  it('保留未知错误的 cause 和 stack', () => {
    const cause = new Error('storage unavailable')
    const error = new Error('database failed', { cause })
    const stack = error.stack
    expect(isLedgerIdempotencyConflict(error)).toBe(false)
    expect(error.cause).toBe(cause)
    expect(error.stack).toBe(stack)
  })
})

// 命名 CHECK 用真实 SQLite 约束验证，包装对象只模拟驱动的 cause 协议。
describe('命名 CHECK', () => {
  it('真实迁移保留旧断言表合法残留，并将匿名 CHECK 升级为精确身份', () => {
    const sqlite = new DatabaseSync(':memory:')
    // 比较迁移前后真实异常；不是以缺失迁移文件或测试导入失败充当红灯。
    const reject = () => {
      try { sqlite.exec('INSERT INTO credit_guard VALUES (0)') } catch (error) { return error }
      throw new Error('Credit guard accepted invalid allocation')
    }
    try {
      migrate(sqlite, 1, 21)
      sqlite.exec('INSERT INTO credit_guard VALUES (1)')
      const before = reject()
      expect(isCheckViolation(before, 'credit_allocation_guard')).toBe(false)
      migrate(sqlite, 22, 22)
      expect(sqlite.prepare('SELECT ok FROM credit_guard').all()).toEqual([{ ok: 1 }])
      const cause = reject()
      const wrapped = new Error('D1 execution failed', { cause })
      const stack = wrapped.stack
      expect(wrapped).toHaveProperty('cause.message', 'CHECK constraint failed: credit_allocation_guard')
      expect(isCheckViolation(wrapped, 'credit_allocation_guard')).toBe(true)
      expect(isCheckViolation(wrapped, 'referral_claim_guard')).toBe(false)
      expect(wrapped.cause).toBe(cause)
      expect(wrapped.stack).toBe(stack)
      const unknown = new Error('Unknown database failure', { cause: new Error('Unknown constraint') })
      const originalCause = unknown.cause, originalStack = unknown.stack
      expect(isCheckViolation(unknown, 'credit_allocation_guard')).toBe(false)
      expect(unknown.cause).toBe(originalCause)
      expect(unknown.stack).toBe(originalStack)
    } finally { sqlite.close() }
  })

  it('区分命名约束和普通 CHECK，并支持 D1 cause 包装', () => {
    const sqlite = new DatabaseSync(':memory:')
    try {
      sqlite.exec('CREATE TABLE guard (ok INTEGER CONSTRAINT referral_guard CHECK (ok = 1))')
      let failure: unknown
      try { sqlite.exec('INSERT INTO guard VALUES (0)') } catch (error) { failure = error }
      const wrapped = new Error('D1 execution failed', { cause: failure })
      expect(isCheckViolation(wrapped, 'referral_guard')).toBe(true)
      expect(isCheckViolation(wrapped, 'credit_guard')).toBe(false)
      expect(isCheckViolation(new Error('CHECK constraint failed: ok = 1'), 'referral_guard')).toBe(false)
      expect(isCheckViolation({ code: '23514', constraint: 'referral_guard' }, 'referral_guard')).toBe(true)
      expect(isCheckViolation({ code: '23505', constraint: 'referral_guard' }, 'referral_guard')).toBe(false)
      expect(wrapped.cause).toBe(failure)
      const cyclic = { cause: {} }
      cyclic.cause = cyclic
      expect(isCheckViolation(cyclic, 'referral_guard')).toBe(false)
    } finally { sqlite.close() }
  })
})

// 实际 Worker 错误附加 SQLite 扩展码；完整约束身份和扩展码都必须吻合。
describe('Worker 扩展约束码', () => {
  it.each(['', 'D1_ERROR: '])('识别实际运行时前缀 %j', (prefix) => {
    expect(isLedgerIdempotencyConflict(new Error(`${prefix}UNIQUE constraint failed: credit_ledger.idempotency_key: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`))).toBe(true)
    expect(isCreditAllocationConflict(new Error(`${prefix}UNIQUE constraint failed: credit_allocations.ledger_key, credit_allocations.grant_id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)`))).toBe(true)
    expect(isCheckViolation(new Error(`${prefix}CHECK constraint failed: referral_guard: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)`), 'referral_guard')).toBe(true)
  })
  it('拒绝不同列集合、不同扩展码和尾随内容', () => {
    for (const suffix of [' (extended: SQLITE_CONSTRAINT_PRIMARYKEY)', ' (extended: SQLITE_CONSTRAINT_UNIQUE) extra']) {
      expect(isLedgerIdempotencyConflict(new Error(`UNIQUE constraint failed: credit_ledger.idempotency_key: SQLITE_CONSTRAINT${suffix}`))).toBe(false)
    }
    expect(isCreditAllocationConflict(new Error('D1_ERROR: UNIQUE constraint failed: credit_allocations.ledger_key: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)'))).toBe(false)
    expect(isCheckViolation(new Error('CHECK constraint failed: other: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)'), 'referral_guard')).toBe(false)
  })
})

// 此处覆盖驱动协议身份，真实事务冲突由双库 payment-contract 与 outcome-contract 验证。
describe('支付事件唯一约束身份', () => {
  it.each([
    { code: '23505', table: 'payment_events', constraint: 'payment_events_provider_event_id_key' },
    new Error('UNIQUE constraint failed: payment_events.provider, payment_events.event_id'),
    new Error('D1_ERROR: UNIQUE constraint failed: payment_events.provider, payment_events.event_id: SQLITE_CONSTRAINT'),
    new Error('D1_ERROR: UNIQUE constraint failed: payment_events.provider, payment_events.event_id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)'),
  ])('接受完整支付事件唯一键 %j', (error) => {
    expect(isPaymentEventConflict(error)).toBe(true)
  })
  it.each([
    null, undefined, 1, 'UNIQUE constraint failed: payment_events.provider, payment_events.event_id',
    { code: '23514', table: 'payment_events', constraint: 'payment_events_provider_event_id_key' },
    { code: '23505', table: 'orders', constraint: 'payment_events_provider_event_id_key' },
    { code: '23505', table: 'payment_events', constraint: 'payment_events_pkey' },
    new Error('UNIQUE constraint failed: payment_events.event_id'),
    new Error('UNIQUE constraint failed: payment_events.event_id, payment_events.provider'),
    new Error('UNIQUE constraint failed: payment_events.provider, payment_events.event_id, payment_events.status'),
    new Error('unexpected: UNIQUE constraint failed: payment_events.provider, payment_events.event_id'),
    new Error('UNIQUE constraint failed: payment_events.provider, payment_events.event_id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)'),
    new Error('UNIQUE constraint failed: payment_events.provider, payment_events.event_id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE) extra'),
  ])('拒绝近似或未知约束 %j', (error) => {
    expect(isPaymentEventConflict(error)).toBe(false)
  })
  it('分类不修改已知错误的对象、堆栈及cause', () => {
    const cause = new Error('original driver failure')
    const error = new Error('UNIQUE constraint failed: payment_events.provider, payment_events.event_id', { cause })
    const stack = error.stack
    expect(isPaymentEventConflict(error)).toBe(true)
    expect(error.cause).toBe(cause)
    expect(error.stack).toBe(stack)
  })
})
