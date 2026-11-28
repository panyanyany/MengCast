import { describe, expect, it } from 'vitest'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const command = { auditId: 'aud_original', adminUserId: 'missing-admin', action: 'order.reconcile', targetType: 'order', targetId: 'order', now: '2026-10-27' }
/** 不存在的管理员按现schema允许留存，读取方再LEFT JOIN显示空邮箱。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
  return { ...h, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}独立后台动作审计`, () => {
  it('可信全部字段原值保存，undefined为SQL null，JSON null和结构化详情按原语义序列化', async () => {
    const h = await setup(backend)
    try {
      await h.store.append(command)
      await h.store.append({ ...command, auditId: 'aud_null', detail: null })
      const text = "' ; DROP TABLE users; --"
      const detail = { status: 'processed', nested: { count: 2, allowed: false }, text }
      await h.store.append({ ...command, auditId: 'aud_json', adminUserId: text, action: text, targetType: text, targetId: text, now: text, detail })
      expect(await h.database.query('SELECT * FROM admin_audit ORDER BY id')).toEqual([
        { id: 'aud_json', admin_user_id: text, action: text, target_type: text, target_id: text, detail: JSON.stringify(detail), created_at: text },
        { id: 'aud_null', admin_user_id: command.adminUserId, action: command.action, target_type: command.targetType, target_id: command.targetId, detail: 'null', created_at: command.now },
        { id: 'aud_original', admin_user_id: command.adminUserId, action: command.action, target_type: command.targetType, target_id: command.targetId, detail: null, created_at: command.now },
      ])
      expect(await h.database.query('SELECT id FROM users')).toEqual([])
    } finally { await h.close() }
  })
  for (const kind of ['primary', 'check'] as const) it(`真实${kind}异常不吞成功，保留原driver对象stack和既有行，连接可继续用`, async () => {
    const h = await setup(backend)
    try {
      await h.store.append(command)
      if (kind === 'check') {
        await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT independent_audit_check CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO audit_guard VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION audit_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit_guard VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION audit_tail()')
        }
      }
      const before = await h.database.query('SELECT * FROM admin_audit')
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'run') return async () => { try { return await s.run() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          return wrap(target.prepare(sql))
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminAuditStore(d1) : createPostgresAdminAuditStore(pg!)
      const error = await store.append({ ...command, auditId: kind === 'primary' ? command.auditId : 'aud_check' }).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack)
      expect(stack).toBeTruthy()
      if (h.d1) expect((error as Error).message).toContain(kind === 'primary' ? 'UNIQUE constraint failed: admin_audit.id' : 'CHECK constraint failed: independent_audit_check')
      else expect(error).toMatchObject({ code: kind === 'primary' ? '23505' : '23514', constraint: kind === 'primary' ? 'admin_audit_pkey' : 'independent_audit_check' })
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual(before)
      if (kind === 'check') await h.database.execute('DROP TRIGGER audit_tail' + (h.d1 ? '' : ' ON admin_audit'))
      await store.append({ ...command, auditId: 'aud_after_failure', detail: { recovered: true } })
      expect(await h.database.query('SELECT id FROM admin_audit ORDER BY id')).toEqual([{ id: 'aud_after_failure' }, { id: 'aud_original' }])
    } finally { await h.close() }
  })
})
