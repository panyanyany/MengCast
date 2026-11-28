import { describe, expect, it } from 'vitest'
import type { AdminMessageStateCommand } from '../../src/server/admin-operations-store'
import { createD1AdminMessageStateStore, createPostgresAdminMessageStateStore } from '../../src/server/platform/database/admin-operations-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const command = (auditId: string, status: 'open' | 'closed' = 'closed'): AdminMessageStateCommand => ({ auditId, status, messageId: 'm1', adminUserId: 'admin-a', now: `2026-${auditId}` })
/** 观测真实驱动边界；并发钩子只暂停真实写入之后，不替代数据库行为。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO contact_messages(id,email,topic,message,status,created_at) VALUES ('m1','one@example.com','help','body','open','2020'),('m2','two@example.com','other','body2','closed','2021')")
  let original: unknown, stack: string | undefined, afterWrite: ((pid: number) => Promise<void>) | undefined
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      try {
        const result = await target.batch(statements), hook = afterWrite; afterWrite = undefined
        if (hook) await hook(0)
        return result
      } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pg = h.pool && { async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, key) {
      if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
        try {
          const result = await target.query(sql, parameters)
          if (sql.startsWith('UPDATE contact_messages') && afterWrite) {
            const hook = afterWrite; afterWrite = undefined
            await hook((await target.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
          }
          return result
        } catch (error) { capture(error); throw error }
      }
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  const store = d1 ? createD1AdminMessageStateStore(d1) : createPostgresAdminMessageStateStore(pg!)
  return { ...h, store, error: () => ({ original, stack }), pause: (hook: (pid: number) => Promise<void>) => { afterWrite = hook } }
}
/** 快照包含留言完整字段及全部审计，验证失败没有任何半提交。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return { messages: await h.database.query('SELECT * FROM contact_messages ORDER BY id'), audit: await h.database.query('SELECT * FROM admin_audit ORDER BY id') }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}留言状态原子管理动作`, () => {
  it('关闭、重复关闭、重新打开分别审计，保留管理员、时间及其它留言字段', async () => {
    const h = await setup(backend)
    try {
      const before = await snapshot(h)
      const commands = [command('a1'), { ...command('a2'), adminUserId: 'admin-b' }, { ...command('a3', 'open'), adminUserId: 'admin-b' }]
      for (const c of commands) {
        await h.store.setStatus(c)
        expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: c.status })
      }
      expect((await snapshot(h)).messages).toEqual(before.messages)
      expect((await snapshot(h)).audit).toEqual(commands.map(c => ({ id: c.auditId, admin_user_id: c.adminUserId, action: 'message.status', target_type: 'message', target_id: c.messageId, detail: JSON.stringify({ status: c.status }), created_at: c.now })))
    } finally { await h.close() }
  })
  it('不存在目标仍成功审计，注入字符串按字面绑定而不影响其它留言', async () => {
    const h = await setup(backend)
    try {
      const before = (await snapshot(h)).messages
      const c = { ...command("aud' --"), messageId: "m1' OR 1=1 --", adminUserId: "admin' --", now: "date' --" }
      await h.store.setStatus(c)
      await h.store.setStatus({ ...command('missing'), messageId: 'missing' })
      expect((await snapshot(h)).messages).toEqual(before)
      const rows = await h.database.query<{ id: string; target_id: string; admin_user_id: string; created_at: string }>('SELECT * FROM admin_audit ORDER BY id')
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({ id: c.auditId, target_id: c.messageId, admin_user_id: c.adminUserId, created_at: c.now })
      expect(rows[1]).toMatchObject({ id: 'missing', target_id: 'missing' })
    } finally { await h.close() }
  })
  it('真实交错关闭再打开，PG第二写等待同一行锁，每个动作独立审计', async () => {
    const h = await setup(backend)
    let release!: () => void, pid: number | undefined, first: Promise<void> | undefined, second: Promise<void> | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      h.pause(async value => { pid = value; await gate })
      first = h.store.setStatus(command('close'))
      let deadline = Date.now() + 2000
      while (pid === undefined && Date.now() < deadline) await new Promise(setImmediate)
      expect(pid).toBeDefined()
      second = h.store.setStatus(command('open', 'open'))
      if (h.pool) {
        let blocked = false; deadline = Date.now() + 5000
        while (!blocked && Date.now() < deadline) {
          const result = await h.pool.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])
          blocked = result.rows[0].blocked
          if (!blocked) await new Promise(setImmediate)
        }
        expect(blocked).toBe(true)
      } else await second
      release(); await Promise.all([first, second])
      expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: 'open' })
      expect(await h.database.query('SELECT id,detail FROM admin_audit ORDER BY id')).toEqual([{ id: 'close', detail: '{"status":"closed"}' }, { id: 'open', detail: '{"status":"open"}' }])
    } finally { release(); await Promise.allSettled([first, second]); await h.close() }
  })
  for (const kind of ['check', 'unique'] as const) it(`真实尾审计${kind}保留原错误和stack，全部回滚且连接继续可用`, async () => {
    const h = await setup(backend)
    try {
      if (kind === 'check') {
        await h.database.execute('CREATE TABLE message_audit_guard(ok INTEGER CONSTRAINT message_audit_check CHECK(ok=1))')
        if (h.d1) await h.database.execute('CREATE TRIGGER message_audit_tail BEFORE INSERT ON admin_audit BEGIN INSERT INTO message_audit_guard(ok) VALUES(0); END')
        else {
          await h.database.execute('CREATE FUNCTION message_audit_tail_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO message_audit_guard(ok) VALUES(0); RETURN NEW; END $$')
          await h.database.execute('CREATE TRIGGER message_audit_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION message_audit_tail_fn()')
        }
      } else {
        await h.database.execute('CREATE UNIQUE INDEX message_audit_unique ON admin_audit(action,target_id)')
        await h.database.execute("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,created_at) VALUES('old','admin','message.status','message','m1','2020')")
      }
      const before = await snapshot(h), c = command('new')
      const error: unknown = await h.store.setStatus(c).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.error().original)
      expect((error as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      if (h.pool) expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: kind === 'check' ? 'message_audit_check' : 'message_audit_unique' })
      else expect((error as Error).message).toMatch(kind === 'check' ? /CHECK constraint failed: message_audit_check/ : /UNIQUE constraint failed/)
      expect(await snapshot(h)).toEqual(before)
      await h.database.execute(kind === 'check' ? `DROP TRIGGER message_audit_tail${h.d1 ? '' : ' ON admin_audit'}` : 'DROP INDEX message_audit_unique')
      await h.store.setStatus(c)
      expect(await h.database.first("SELECT status FROM contact_messages WHERE id='m1'")).toEqual({ status: 'closed' })
      expect((await snapshot(h)).audit).toHaveLength(before.audit.length + 1)
    } finally { await h.close() }
  })
})
