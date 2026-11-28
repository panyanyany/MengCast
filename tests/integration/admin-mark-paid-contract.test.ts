import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createD1AdminMarkPaidStore } from '../../src/server/platform/database/d1-admin-credit-store'
import { createPostgresAdminMarkPaidStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { markOrderPaid } from '../../src/server/admin-order-payment'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }

/** 显式原生依赖保留真实数据库，只以通知端口观察提交边界。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('admin','admin@example.com','2026-01-01')")
  const store = backend === 'd1' ? createD1AdminMarkPaidStore(h.d1!) : createPostgresAdminMarkPaidStore(h.pool!)
  return { ...h, store }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 真实后台补单服务`, () => {
  it('通知前订单、积分和审计已经提交，原始备注不修剪', async () => {
    const h = await setup(backend)
    try {
      const note = '  verified payment  '
      const notifyPaid = vi.fn(async (id: string) => {
        expect(id).toBe('order')
        expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
        expect(await h.database.query('SELECT detail FROM admin_audit')).toEqual([{ detail: JSON.stringify({ note }) }])
      })
      await markOrderPaid({ store: h.store, notifyPaid }, 'admin', 'order', note)
      expect(notifyPaid).toHaveBeenCalledOnce()
      expect(await h.database.query('SELECT note,idempotency_key FROM credit_ledger')).toEqual([
        { note: `admin mark-paid: ${note}`, idempotency_key: 'order:order' },
      ])
      await expect(markOrderPaid({ store: h.store, notifyPaid }, 'admin', 'order', note))
        .rejects.toMatchObject({ code: 'order_already_paid' })
      expect(notifyPaid).toHaveBeenCalledOnce()
    } finally {
      await h.close()
    }
  })

  it('真实审计尾错保持原异常，不通知且全部回滚', async () => {
    const h = await setup(backend)
    let original: unknown
    try {
      if (backend === 'd1') {
        await h.database.execute('CREATE TABLE unrelated_audit_guard(ok INTEGER CONSTRAINT unrelated_audit_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER audit_failure BEFORE INSERT ON admin_audit BEGIN INSERT INTO unrelated_audit_guard(ok) VALUES(0); END')
      } else {
        await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT unrelated_audit_check CHECK(action<>'order.mark_paid')")
      }
      let store = h.store
      if (backend === 'd1') {
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async statements => {
          try {
            return await batch(statements)
          } catch (error) {
            original = error
            throw error
          }
        }
      } else {
        store = createPostgresAdminMarkPaidStore({ async connect() {
          const client = await h.pool!.connect()
          return new Proxy(client, { get(target, key) {
            if (key !== 'query') return Reflect.get(target, key)
            return (...args: unknown[]) => Reflect.apply(target.query, target, args).catch((error: unknown) => {
              original = error
              throw error
            })
          } })
        } })
      }
      const notifyPaid = vi.fn(async () => {})
      const error = await markOrderPaid({ store, notifyPaid }, 'admin', 'order', 'verified').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect(notifyPaid).not.toHaveBeenCalled()
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally {
      await h.close()
    }
  })

  it('通知异常保留原对象，不回滚已经提交的补单事实', async () => {
    const h = await setup(backend)
    try {
      const error = new Error('Notification unavailable')
      const notifyPaid = async () => { throw error }
      await expect(markOrderPaid({ store: h.store, notifyPaid }, 'admin', 'order', 'verified')).rejects.toBe(error)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT action FROM admin_audit')).toEqual([{ action: 'order.mark_paid' }])
    } finally {
      await h.close()
    }
  })

  it('空备注不写入或通知', async () => {
    const h = await setup(backend)
    try {
      const notifyPaid = vi.fn(async () => {})
      for (const note of [undefined, '', '  ']) {
        await expect(markOrderPaid({ store: h.store, notifyPaid }, 'admin', 'order', note))
          .rejects.toMatchObject({ code: 'note_required' })
      }
      expect(notifyPaid).not.toHaveBeenCalled()
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'pending' })
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally {
      await h.close()
    }
  })
})

it('D1 真实补单快照变化返回409中文提示，不转译未知约束', async () => {
  const h = await setup('d1')
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    h.d1!.batch = async statements => {
      await h.database.execute('UPDATE orders SET credits=25')
      return batch(statements)
    }
    const notifyPaid = vi.fn(async () => {})
    await expect(markOrderPaid({ store: h.store, notifyPaid }, 'admin', 'order', 'verified')).rejects.toMatchObject({
      status: 409, code: 'order_changed', message: '订单已变化，请刷新后重新核对',
    })
    expect(notifyPaid).not.toHaveBeenCalled()
    expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
  } finally {
    await h.close()
  }
})
