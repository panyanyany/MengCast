import { describe, expect, it } from 'vitest'
import { createD1AdminOperationsStore, createPostgresAdminOperationsStore } from '../../src/server/platform/database/admin-operations-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const page = { limit: 50, offset: 0 }, privatePayload = 'merchant_customer_private_payload'
/** 只读列表夹具按原表字段建立，不引入支付或账务写入口。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  const store = h.d1 ? createD1AdminOperationsStore(h.d1) : createPostgresAdminOperationsStore(h.pool!)
  if (seeded) {
    await h.database.execute("INSERT INTO users(id,email,role,status,created_at) VALUES ('active','Admin@Example.com','admin','active','2020'),('deleted','deleted@example.com','admin','deleted','2020'),('other','other@example.com','user','active','2020')")
    for (const [id, user, status, created] of [['m1', 'other', 'open', '2026-01-01'], ['m2', null, 'closed', '2026-01-03'], ['m3', 'deleted', 'open', '2026-01-02']])
      await h.database.execute(`INSERT INTO contact_messages(id,user_id,email,topic,message,status,created_at) VALUES (${Array.from({ length: 7 }, (_, i) => p(i + 1)).join(',')})`,
        [id, user, `${id}@example.com`, `topic:${id}`, `message:${id}`, status, created])
    for (const [id, order, status, error, created] of [['e1', 'order-a', 'processed', null, '2026-01-01'], ['e2', 'other-order', 'failed', 'provider error', '2026-01-03'], ['e3', null, 'custom-status', null, '2026-01-02']])
      await h.database.execute(`INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,error,payload,created_at) VALUES (${Array.from({ length: 9 }, (_, i) => p(i + 1)).join(',')})`,
        [id, 'mock', `event:${id}`, 'payment', order, status, error, JSON.stringify({ privatePayload }), created])
    for (const [id, admin, detail, created] of [['a1', 'active', null, '2026-01-01'], ['a2', 'deleted', '{"preserve":"raw JSON"}', '2026-01-03'], ['a3', 'missing', 'null', '2026-01-02']])
      await h.database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at) VALUES (${Array.from({ length: 7 }, (_, i) => p(i + 1)).join(',')})`,
        [id, admin, 'message.status', 'message', 'other-target', detail, created])
  }
  return { ...h, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台运营原生读取`, () => {
  it('空表三个查询都返回空数组，不虚构默认业务行', async () => {
    const h = await setup(backend, false)
    try {
      expect(await h.store.listMessages({ ...page, status: 'open' })).toEqual([])
      expect(await h.store.listPaymentEvents(page)).toEqual([])
      expect(await h.store.listAudit(page)).toEqual([])
    } finally { await h.close() }
  })
  it('留言跨用户保留全部字段，按status过滤和created倒序分页，注入值不扩查询', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.listMessages({ ...page, status: 'open' })).toEqual([
        { id: 'm3', user_id: 'deleted', email: 'm3@example.com', topic: 'topic:m3', message: 'message:m3', status: 'open', created_at: '2026-01-02' },
        { id: 'm1', user_id: 'other', email: 'm1@example.com', topic: 'topic:m1', message: 'message:m1', status: 'open', created_at: '2026-01-01' },
      ])
      expect((await h.store.listMessages({ status: 'open', limit: 1, offset: 1 })).map(row => row.id)).toEqual(['m1'])
      expect(await h.store.listMessages({ status: 'open', limit: 1, offset: 2 })).toEqual([])
      expect((await h.store.listMessages({ ...page, status: 'closed' })).map(row => row.id)).toEqual(['m2'])
      for (const status of ['', 'unknown', "open' OR 1=1 --"]) expect(await h.store.listMessages({ ...page, status })).toEqual([])
    } finally { await h.close() }
  })
  it('支付事件省略/空status沿原全部查询，任意status绑定过滤，固定摘要不含payload', async () => {
    const h = await setup(backend)
    try {
      const events = await h.store.listPaymentEvents(page)
      expect(events.map(row => row.id)).toEqual(['e2', 'e3', 'e1'])
      expect(events[0]).toEqual({ id: 'e2', provider: 'mock', event_id: 'event:e2', event_type: 'payment', order_id: 'other-order', status: 'failed', error: 'provider error', created_at: '2026-01-03' })
      for (const event of events) expect(Object.keys(event).sort()).toEqual(['created_at', 'error', 'event_id', 'event_type', 'id', 'order_id', 'provider', 'status'])
      expect(JSON.stringify(events)).not.toContain(privatePayload)
      expect(await h.store.listPaymentEvents({ ...page, status: '' })).toEqual(events)
      expect((await h.store.listPaymentEvents({ ...page, status: 'failed' })).map(row => row.id)).toEqual(['e2'])
      expect((await h.store.listPaymentEvents({ ...page, status: 'custom-status' })).map(row => row.id)).toEqual(['e3'])
      expect((await h.store.listPaymentEvents({ limit: 1, offset: 1 })).map(row => row.id)).toEqual(['e3'])
      expect(await h.store.listPaymentEvents({ ...page, status: "failed' OR 1=1 --" })).toEqual([])
      expect(await h.store.listPaymentEvents({ limit: 1, offset: 3 })).toEqual([])
    } finally { await h.close() }
  })
  it('审计保留a.*和原JSON，deleted管理员原email保留、物理缺失才null，分页按创建倒序', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.listAudit(page)).toEqual([
        { id: 'a2', admin_user_id: 'deleted', action: 'message.status', target_type: 'message', target_id: 'other-target', detail: '{"preserve":"raw JSON"}', created_at: '2026-01-03', admin_email: 'deleted@example.com' },
        { id: 'a3', admin_user_id: 'missing', action: 'message.status', target_type: 'message', target_id: 'other-target', detail: 'null', created_at: '2026-01-02', admin_email: null },
        { id: 'a1', admin_user_id: 'active', action: 'message.status', target_type: 'message', target_id: 'other-target', detail: null, created_at: '2026-01-01', admin_email: 'Admin@Example.com' },
      ])
      expect((await h.store.listAudit({ limit: 1, offset: 1 })).map(row => row.id)).toEqual(['a3'])
      await h.database.execute("DELETE FROM users WHERE id='deleted'")
      expect((await h.store.listAudit({ limit: 1, offset: 0 }))[0]!.admin_email).toBeNull()
      expect(await h.store.listAudit({ limit: 1, offset: 3 })).toEqual([])
    } finally { await h.close() }
  })
  for (const [operation, table] of [['messages', 'contact_messages'], ['events', 'payment_events'], ['audit', 'admin_audit']] as const)
    it(`${operation}真实表错误保留driver原对象及stack，不变成空数组`, async () => {
      const h = await setup(backend)
      try {
        await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_${table}`)
        let original: unknown, stack: string | undefined
        const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
        const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
              if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
              if (k === 'all') return async () => { try { return await s.all() } catch (error) { capture(error); throw error } }
              const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
            } })
            try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
          }
          const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
        } })
        const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
          try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
        } }
        const store = d1 ? createD1AdminOperationsStore(d1) : createPostgresAdminOperationsStore(pg!)
        const query = operation === 'messages' ? store.listMessages({ ...page, status: 'open' }) : operation === 'events' ? store.listPaymentEvents(page) : store.listAudit(page)
        const error = await query.catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
        expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
      } finally { await h.close() }
    })
})
