import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import type { RefundCommand } from '../../src/server/payments/refund-store'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
/** 专用 PG schema 中使用真实入账建立可退款订单。 */
async function setup(paid = true) {
  const h = await createBusinessHarness('postgres')
  await h.seed(seed)
  if (paid) {
    await postPostgresLedger(h.pool!, { userId: 'buyer', delta: 10, reason: 'purchase', refId: 'order', idempotencyKey: 'order:order' })
    await h.database.execute("UPDATE orders SET status='paid',paid_amount_cents=100,provider_payment_id='payment'")
  }
  return { ...h, store: createPostgresRefundStore(h.pool!) }
}
/** 事件键与业务退款键独立，可覆盖迟到重放。 */
function command(key = 'refund', eventId = key): RefundCommand {
  return { orderId: 'order', refund: { refundKey: key, amountCents: 80, note: 'refund' }, now,
    event: { provider: 'mock', eventId, eventType: 'refunded', orderId: 'order', status: 'processed', error: null, payload: '{}', now } }
}
/** 用真实锁等待证明两个调用均已到达事务锁边界，避免固定延时。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, pid: number, count: number) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const row = await h.database.first<{ n: string }>(`WITH RECURSIVE waiting(pid) AS (SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid))) SELECT count(*) AS n FROM waiting`, [pid])
    if (Number(row?.n) >= count) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error('Refunds did not reach account lock')
}
describe('PG 原生退款', () => {
  it('不同退款键锁后重算，两个 80/100 退款累计封顶', async () => {
    const h = await setup()
    const blocker = await h.pool!.connect()
    let pending: Promise<unknown> | undefined
    try {
      await blocker.query('BEGIN')
      await blocker.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      pending = Promise.all([h.store.refund(command('a')), h.store.refund(command('b'))])
      await waitBlocked(h, pid, 2)
      await blocker.query('COMMIT')
      await pending
      expect(await h.database.first('SELECT refunded_amount_cents,refunded_credits,status FROM orders')).toEqual({ refunded_amount_cents: 100, refunded_credits: 10, status: 'refunded' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    } finally { await blocker.query('ROLLBACK'); await pending?.catch(() => {}); blocker.release(); await h.close() }
  }, 15000)
  it('同键并发只回收一次，失败不能覆盖成功，迟到事件登记', async () => {
    const h = await setup()
    try {
      const results = await Promise.all([h.store.refund(command('same')), h.store.refund(command('same'))])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'processed'])
      await h.store.recordFailure({ ...command('same').event!, status: 'failed', error: 'late' })
      expect(await h.store.seen('mock', 'same')).toBe('processed')
      expect(await h.store.refund(command('same', 'later'))).toMatchObject({ status: 'duplicate' })
      expect(await h.store.seen('mock', 'later')).toBe('processed')
      expect(await h.read(seed)).toMatchObject({ balance: 2, grants: 2, ledger: 2 })
    } finally { await h.close() }
  })
  for (const target of ['orders', 'payment_events']) {
    it(`${target} 尾 CHECK 失败全回滚，保留原始异常并可重试`, async () => {
      const h = await setup()
      try {
        await h.database.execute(`ALTER TABLE ${target} ADD CONSTRAINT unknown_refund_check CHECK (${target === 'orders' ? 'refunded_amount_cents=0' : "event_type<>'refunded'"})`)
        const error = await h.store.refund(command()).catch((e: unknown) => e)
        expect(error).toMatchObject({ code: '23514', constraint: 'unknown_refund_check' })
        expect((error as Error).stack).toContain('error:')
        expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
        expect(await h.store.seen('mock', 'refund')).toBeNull()
        await h.database.execute(`ALTER TABLE ${target} DROP CONSTRAINT unknown_refund_check`)
        await h.store.recordFailure({ ...command().event!, status: 'failed', error: 'retry' })
        expect(await h.store.refund(command())).toMatchObject({ status: 'processed' })
      } finally { await h.close() }
    })
  }
  it('退款先到抛错，mismatch 未入账只结案', async () => {
    const h = await setup(false)
    try {
      await expect(h.store.refund(command())).rejects.toThrow(/refund before payment/)
      await h.database.execute("INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,payload,created_at) VALUES ('m','mock','m','paid','order','mismatch','{}',$1)", [now])
      expect(await h.store.refund(command())).toMatchObject({ status: 'processed', note: 'refund of unfulfilled mismatch payment' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, grants: 0, ledger: 0, order: 'refunded' })
    } finally { await h.close() }
  })
  it('支付号优先定位退款订单，跨商或跨单事件拒绝', async () => {
    const h = await setup()
    try {
      expect(await h.store.findOrder('mock', { kind: 'refunded', eventId: 'e', eventType: 'refunded', orderId: 'wrong', providerPaymentId: 'payment', refundAmountCents: 80, originalAmountCents: 100, refundId: 'r' })).toMatchObject({ id: 'order' })
      const input = command()
      input.event!.provider = 'stripe'
      await expect(h.store.refund(input)).rejects.toThrow(/does not match/)
      input.event!.provider = 'mock'; input.event!.orderId = 'other'
      await expect(h.store.refund(input)).rejects.toThrow(/does not match/)
      expect(await h.read(seed)).toMatchObject({ balance: 10, grants: 10, ledger: 10 })
    } finally { await h.close() }
  })
})
