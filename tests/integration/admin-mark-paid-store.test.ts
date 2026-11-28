import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createD1AdminMarkPaidStore } from '../../src/server/platform/database/d1-admin-credit-store'

import { createPostgresAdminMarkPaidStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { AdminMarkPaidConflictError } from '../../src/server/admin-credit-store'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processPaymentEvent } from '../../src/server/orders'
import { site } from '../../src/config/site'

const now = '2026-10-27T00:00:00.000Z'
const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const command = { orderId: 'order', adminUserId: 'admin', auditId: 'audit-mark-paid', note: 'verified payment', now }
/** 真实数据库里的待付订单、管理员及另一账户用于检查原子性与隔离。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('admin','admin@example.com','2026-01-01'),('other','other@example.com','2026-01-01')")
  return { ...h, store: backend === 'd1' ? createD1AdminMarkPaidStore(h.d1!) : createPostgresAdminMarkPaidStore(h.pool!) }
}
it('D1 补单积分、订单和审计共同提交', async () => {
  const h = await setup('d1')
  try {
    await createD1AdminMarkPaidStore(h.d1!).markPaid(command)
    expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
    expect(await h.database.query('SELECT action,target_id FROM admin_audit')).toEqual([{ action: 'order.mark_paid', target_id: 'order' }])
  } finally { await h.close() }
})
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 原生后台补单`, () => {
  it('购买、订单及审计同时提交，不发邀请奖励', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer','other','pending','2026-01-01')")
      await h.store.markPaid(command)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT idempotency_key,note FROM credit_ledger')).toEqual([{ idempotency_key: 'order:order', note: 'admin mark-paid: verified payment' }])
      expect(await h.database.query('SELECT id,admin_user_id,action,target_type,target_id,detail,created_at FROM admin_audit')).toEqual([{ id: command.auditId, admin_user_id: 'admin', action: 'order.mark_paid', target_type: 'order', target_id: 'order', detail: JSON.stringify({ note: command.note }), created_at: now }])
      expect(await h.database.first("SELECT status FROM referrals WHERE invitee_id='buyer'")).toEqual({ status: 'pending' })
      expect(await h.database.first("SELECT credits FROM users WHERE id='other'")).toEqual({ credits: 0 })
      await expect(h.store.markPaid(command)).rejects.toMatchObject({ code: 'order_already_paid' })
    } finally { await h.close() }
  })
  it.each(['paid', 'refunded', 'subscription', 'plan', 'missing'] as const)('拒绝订单资格 %s，零积分终态也不能恢复', async state => {
    const h = await setup(backend)
    try {
      if (state === 'paid' || state === 'refunded') await h.database.execute(`UPDATE orders SET status='${state}',credits=0`)
      if (state === 'subscription') await h.database.execute("UPDATE orders SET subscription_id='existing-sub'")
      if (state === 'plan') await h.database.execute(`UPDATE orders SET package_id='${site.plans[0].id}'`)
      await expect(h.store.markPaid({ ...command, orderId: state === 'missing' ? 'missing' : 'order' })).rejects.toMatchObject({ code: state === 'missing' ? 'not_found' : state === 'plan' || state === 'subscription' ? 'subscription_order_use_reconcile' : 'order_already_paid' })
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
  it.each(['audit', 'unique'] as const)('未知 %s 尾错回滚订单、积分及审计', async fault => {
    const h = await setup(backend)
    let original: unknown
    try {
      if (fault === 'audit') {
        if (backend === 'd1') {
          await h.database.execute('CREATE TABLE audit_failure(ok INTEGER CONSTRAINT unrelated_audit_check CHECK(ok=1))')
          await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_failure(ok) VALUES(0); END')
        } else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT unrelated_audit_check CHECK(action<>'order.mark_paid')")
      } else await h.database.execute("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,created_at) VALUES ('audit-mark-paid','admin','existing','order','order','2026-01-01')")
      let store = h.store
      if (backend === 'd1') {
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async statements => { try { return await batch(statements) } catch (error) { original = error; throw error } }
      } else store = createPostgresAdminMarkPaidStore({ async connect() {
        const client = await h.pool!.connect()
        return new Proxy(client, { get(target, key) {
          if (key !== 'query') return Reflect.get(target,key)
          return (...args: unknown[]) => Reflect.apply(target.query,target,args).catch((error: unknown) => { original=error; throw error })
        } })
      } })
      const error = await store.markPaid(command).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect(error).not.toBeInstanceOf(AdminMarkPaidConflictError)
      expect(error).toHaveProperty('stack', expect.any(String))
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.database.query('SELECT action FROM admin_audit')).toEqual(fault === 'unique' ? [{ action: 'existing' }] : [])
    } finally { await h.close() }
  })
  it('真实 webhook 与补单竞争共享购买键，只入账一次', async () => {
    const h = await setup(backend)
    try {
      const store = backend === 'd1' ? createPaymentStore({ backend, database: h.d1! }) : createPaymentStore({ backend, pool: h.pool! })
      const deps = { store, siteDomain: 'local', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
      const results = await Promise.allSettled([h.store.markPaid(command), processPaymentEvent(deps,'mock', { kind: 'paid', eventId: 'webhook', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'remote-payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }, '{}')])
      expect(results[1].status).toBe('fulfilled')
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT idempotency_key FROM credit_ledger')).toEqual([{ idempotency_key: 'order:order' }])
    } finally { await h.close() }
  })
})
for (const backend of ['d1','postgres'] as const) it.each(['owner','credits','package','zeroRefund'] as const)(`${backend} 锁后或批前 %s 改变不按旧订单入账`, async field => {
  const h = await setup(backend), blocker = await h.pool?.connect()
  let pending: Promise<unknown> | undefined
  try {
    if (field === 'zeroRefund') await h.database.execute('UPDATE orders SET credits=0')
    const patch = { owner: "user_id='other'", credits: 'credits=25', package: "package_id='changed'", zeroRefund: "status='refunded'" }[field]
    if (backend === 'd1') {
      const batch = h.d1!.batch.bind(h.d1!)
      h.d1!.batch = async statements => { await h.database.execute(`UPDATE orders SET ${patch}`); return batch(statements) }
      pending = h.store.markPaid(command).catch((e: unknown) => e)
    } else {
      await blocker!.query('BEGIN'); await blocker!.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
      const pid = (await blocker!.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      pending = h.store.markPaid(command).catch((e: unknown) => e)
      let waiting = false
      for (let i=0;i<100&&!waiting;i++) {
        waiting = (await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount! > 0
        if (!waiting) await new Promise(resolve => setTimeout(resolve,10))
      }
      expect(waiting).toBe(true)
      await blocker!.query(`UPDATE orders SET ${patch}`); await blocker!.query('COMMIT')
    }
    expect(await pending).toBeInstanceOf(Error)
    if (field === 'zeroRefund') expect(await pending).toMatchObject({ code: 'order_already_paid', status: 409 })
    else expect(await pending).toBeInstanceOf(AdminMarkPaidConflictError)
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    expect(await h.database.query("SELECT credits FROM users WHERE id IN ('buyer','other')")).toEqual([{ credits: 0 },{ credits: 0 }])
    expect(await h.database.first('SELECT status FROM orders')).toEqual({ status: field === 'zeroRefund' ? 'refunded' : 'pending' })
  } finally { if(blocker) { await blocker.query('ROLLBACK'); blocker.release() }; if(pending) await pending; await h.close() }
})
for (const backend of ['d1','postgres'] as const) it(`${backend} 同订单并发补单一份审计和账务，拒绝方明确409`, async () => {
  const h = await setup(backend)
  try {
    const results = await Promise.allSettled([h.store.markPaid(command),h.store.markPaid({ ...command,auditId: 'audit-other' })])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect(results.find(r=>r.status==='rejected')).toMatchObject({ reason: { code: 'order_already_paid',status:409 } })
    expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta:10 }])
    expect(await h.database.query('SELECT action FROM admin_audit')).toEqual([{ action:'order.mark_paid' }])
  } finally { await h.close() }
})
it('D1 快照失败后的诊断读取失败，仍保留原 guard 异常', async () => {
  const h = await setup('d1')
  let original: unknown
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      await h.database.execute('UPDATE orders SET credits=25')
      try { return await batch(statements) } catch (error) {
        original=error
        await h.database.execute('DROP TABLE orders')
        throw error
      }
    }
    expect(await h.store.markPaid(command).catch((e: unknown)=>e)).toBe(original)
    expect(original).toBeInstanceOf(Error)
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
  } finally { await h.close() }
})
