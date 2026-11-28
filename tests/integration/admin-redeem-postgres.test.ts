import { describe, expect, it } from 'vitest'
import type { AdminRedeemCreateCommand } from '../../src/server/admin-redeem-store'
import { createPostgresAdminRedeemStore } from '../../src/server/platform/database/postgres-admin-redeem-store'
import { createBusinessHarness } from './business-harness'

const command = (codes = ['CODE1', 'CODE2']): AdminRedeemCreateCommand => ({ codes, adminUserId: 'admin', auditId: 'aud_create', now: '2026', batchId: 'batch', credits: 10, maxUses: 3, creditValidDays: null, expiresAt: null, note: '活动' })
const disable = (auditId = 'aud_disable') => ({ auditId, adminUserId: 'admin-other', now: '2027', code: 'CODE1' })
/** 专用连接观测真实驱动错误/释放，并可暂停首个真实UPDATE后的持锁事务。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  let original: unknown, stack: string | undefined, active = 0, afterUpdate: ((pid: number) => Promise<void>) | undefined
  const pool = { async connect() {
    const client = await h.pool!.connect(); active++
    return new Proxy(client, { get(target, key) {
      if (key === 'release') return (...args: Parameters<typeof target.release>) => { active--; return target.release(...args) }
      if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
        try {
          const result = await target.query(sql, parameters)
          if (sql.startsWith('UPDATE redeem_codes') && afterUpdate) {
            const hook = afterUpdate; afterUpdate = undefined
            await hook((await target.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
          }
          return result
        } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
      }
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  return { ...h, store: createPostgresAdminRedeemStore(pool), error: () => ({ original, stack }), active: () => active,
    pause: (hook: (pid: number) => Promise<void>) => { afterUpdate = hook } }
}
/** 全表快照验证未知尾约束失败时旧码及审计均无损。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return { codes: await h.database.query('SELECT * FROM redeem_codes ORDER BY code'), audit: await h.database.query('SELECT * FROM admin_audit ORDER BY id') }
}
/** 真实审计表CHECK/UNIQUE尾部故障，不用模拟抛错代替回滚证据。 */
async function fault(h: Awaited<ReturnType<typeof setup>>, kind: 'check' | 'unique') {
  if (kind === 'check') {
    await h.database.execute('CREATE TABLE redeem_admin_guard(ok INTEGER CONSTRAINT redeem_admin_check CHECK(ok=1))')
    await h.database.execute('CREATE FUNCTION redeem_admin_tail_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO redeem_admin_guard VALUES(0); RETURN NEW; END $$')
    await h.database.execute('CREATE TRIGGER redeem_admin_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION redeem_admin_tail_fn()')
  } else {
    await h.database.execute('CREATE UNIQUE INDEX redeem_admin_unique ON admin_audit(admin_user_id)')
    await h.database.execute("INSERT INTO admin_audit VALUES('old','blocked','old','old','old',NULL,'2020')")
  }
}
describe('PostgreSQL后台兑换码原子审计', () => {
  it('1000码原生JSON参数整批创建，NULL字段与实际码数审计一致', async () => {
    const h = await setup()
    try {
      const c = command(Array.from({ length: 1000 }, (_, i) => `CODE${i}`))
      expect(await h.store.createBatch(c)).toBe('created')
      const rows = await h.database.query('SELECT * FROM redeem_codes ORDER BY code')
      expect(rows).toHaveLength(1000); expect(h.active()).toBe(0)
      expect(rows[0]).toEqual({ code: 'CODE0', batch_id: 'batch', credits: 10, max_uses: 3, used_count: 0, credit_valid_days: null, expires_at: null, note: '活动', disabled_at: null, created_by: 'admin', created_at: '2026' })
      const audit = await h.database.first<Record<string, unknown>>('SELECT * FROM admin_audit')
      expect(audit).toEqual({ id: c.auditId, admin_user_id: c.adminUserId, action: 'redeem.create', target_type: 'redeem_batch', target_id: c.batchId, detail: JSON.stringify({ credits: 10, count: 1000, maxUses: 3, creditValidDays: null, expiresAt: null, note: '活动' }), created_at: c.now })
    } finally { await h.close() }
  })
  it('有效期备注身份与code注入值绑定为字面量，count使用实际codes.length', async () => {
    const h = await setup()
    try {
      const c = { ...command(["CODE' --"]), batchId: "batch' --", adminUserId: "admin' --", auditId: "aud' --", creditValidDays: 30, expiresAt: '2099', note: "note'); DROP TABLE users; --" }
      expect(await h.store.createBatch(c)).toBe('created')
      expect(await h.database.first('SELECT * FROM redeem_codes')).toMatchObject({ code: c.codes[0], batch_id: c.batchId, created_by: c.adminUserId, note: c.note, credit_valid_days: 30, expires_at: '2099' })
      const row = await h.database.first<{ detail: string }>('SELECT detail FROM admin_audit')
      expect(JSON.parse(row!.detail)).toEqual({ credits: 10, count: 1, maxUses: 3, creditValidDays: 30, expiresAt: '2099', note: c.note })
    } finally { await h.close() }
  })
  it('首次停用原子审计，重复无新增审计，missing404无写入', async () => {
    const h = await setup()
    try {
      await h.store.createBatch(command())
      await h.store.disable(disable())
      const before = await snapshot(h)
      expect(await h.database.first("SELECT disabled_at FROM redeem_codes WHERE code='CODE1'")).toEqual({ disabled_at: '2027' })
      expect(before.audit).toHaveLength(2)
      expect(before.audit).toContainEqual({ id: 'aud_disable', admin_user_id: 'admin-other', action: 'redeem.disable', target_type: 'redeem_code', target_id: 'CODE1', detail: null, created_at: '2027' })
      await h.store.disable({ ...disable('aud_repeat'), now: '2099' })
      await expect(h.store.disable({ ...disable('aud_missing'), code: "missing' OR 1=1 --" })).rejects.toMatchObject({ status: 404, code: 'not_found' })
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  it('两连接真实行锁等待后首次停用仅一审计，后请求不覆盖时间', async () => {
    const h = await setup()
    let release!: () => void, pid: number | undefined, first: Promise<void> | undefined, second: Promise<void> | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      await h.store.createBatch(command())
      h.pause(async value => { pid = value; await gate })
      first = h.store.disable(disable('first'))
      let deadline = Date.now() + 2000
      while (pid === undefined && Date.now() < deadline) await new Promise(setImmediate)
      expect(pid).toBeDefined()
      second = h.store.disable({ ...disable('second'), now: '2028' })
      let blocked = false; deadline = Date.now() + 5000
      while (!blocked && Date.now() < deadline) {
        const result = await h.pool!.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])
        blocked = result.rows[0].blocked
        if (!blocked) await new Promise(setImmediate)
      }
      expect(blocked).toBe(true)
      release(); await Promise.all([first, second])
      expect(await h.database.query("SELECT id FROM admin_audit WHERE action='redeem.disable'")).toEqual([{ id: 'first' }])
      expect(await h.database.first("SELECT disabled_at FROM redeem_codes WHERE code='CODE1'")).toEqual({ disabled_at: '2027' })
      expect(h.active()).toBe(0)
    } finally { release(); await Promise.allSettled([first, second]); await h.close() }
  })
  it('只精确code冲突返回code_exists，整批与审计回滚；审计PK冲突保原错误', async () => {
    const h = await setup()
    try {
      await h.store.createBatch(command())
      const before = await snapshot(h)
      const conflict = await h.store.createBatch({ ...command(['NEW', 'CODE1']), auditId: 'retry', batchId: 'new' })
      expect(conflict).toMatchObject({ status: 'code_exists', cause: h.error().original })
      if (typeof conflict === 'string') throw new Error('expected code conflict')
      expect(conflict.cause).toBe(h.error().original); expect((conflict.cause as Error).stack).toBe(h.error().stack)
      expect(await snapshot(h)).toEqual(before)
      const error: unknown = await h.store.createBatch({ ...command(['NEW']), batchId: 'new' }).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.error().original)
      expect((error as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  for (const action of ['create', 'disable'] as const) for (const kind of ['check', 'unique'] as const) it(`${action}真实尾审计${kind}原错误全回滚，旧数据无损`, async () => {
    const h = await setup()
    try {
      await h.store.createBatch(command())
      await fault(h, kind)
      const before = await snapshot(h)
      const error: unknown = await (action === 'create'
        ? h.store.createBatch({ ...command(['NEW1', 'NEW2']), auditId: 'tail', batchId: 'new', adminUserId: 'blocked' })
        : h.store.disable({ ...disable('tail'), adminUserId: 'blocked' })).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.error().original)
      expect((error as Error).stack).toBe(h.error().stack); expect(h.error().stack).toBeTruthy()
      expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: kind === 'check' ? 'redeem_admin_check' : 'redeem_admin_unique' })
      expect(await snapshot(h)).toEqual(before)
      expect(h.active()).toBe(0)
      await h.database.execute(kind === 'check' ? 'DROP TRIGGER redeem_admin_tail ON admin_audit' : 'DROP INDEX redeem_admin_unique')
      if (action === 'create') expect(await h.store.createBatch({ ...command(['NEW1', 'NEW2']), auditId: 'tail', batchId: 'new', adminUserId: 'blocked' })).toBe('created')
      else await h.store.disable({ ...disable('tail'), adminUserId: 'blocked' })
      expect(h.active()).toBe(0)
    } finally { await h.close() }
  })
})
