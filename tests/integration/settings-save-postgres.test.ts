import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createId } from '../../src/server/util'

const command = { adminId: 'admin', now: '2026-10-27', patch: { maintenance: true } }
/** 每个场景独占PG schema，未知错误观测只包真实驱动，不替换查询结果。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  let original: unknown
  const pool = { async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, key) {
      if (key === 'query') return async (...args: unknown[]) => {
        try { return await Reflect.apply(target.query, target, args) } catch (error) { original = error; throw error }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  return { ...h, store: createPostgresSettingsSaveStore(pool), original: () => original }
}
describe('PostgreSQL设置原子保存', () => {
  it('原生多键及中文JSON类型正确，旧未知坏字段保留，revision等审计ID', async () => {
    const h = await setup()
    try {
      await h.database.execute("INSERT INTO settings VALUES ('legacy.deleted','{bad',NULL,'old')")
      const result = await h.store.save({ ...command, patch: { maintenance: true, generationDailyCap: 7, 'announcement.zh': '中文公告' } })
      expect(result.changed).toBe(true)
      const audit = await h.database.first<{ id: string; detail: string; admin_user_id: string; action: string; target_type: string; target_id: string }>('SELECT * FROM admin_audit')
      expect(audit).toMatchObject({ id: result.revision, admin_user_id: 'admin', action: 'settings.update', target_type: 'settings', target_id: 'runtime' })
      expect(JSON.parse(audit!.detail)).toEqual({ maintenance: { from: false, to: true }, generationDailyCap: { from: 0, to: 7 }, 'announcement.zh': { from: '', to: '中文公告' } })
      expect(await h.database.query('SELECT key,value FROM settings ORDER BY key')).toEqual([
        { key: 'announcement.zh', value: '"中文公告"' }, { key: 'generationDailyCap', value: '7' },
        { key: 'legacy.deleted', value: '{bad' }, { key: 'maintenance', value: 'true' },
      ])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: result.revision }])
    } finally { await h.close() }
  })
  it('默认删除和noop保留revision及元信息，不强制清理冗余默认', async () => {
    const h = await setup()
    try {
      await h.store.save(command)
      const reset = await h.store.save({ ...command, patch: { maintenance: false } })
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.store.save({ ...command, patch: { maintenance: false } })).toEqual({ changed: false, revision: reset.revision })
      await h.database.execute("INSERT INTO settings VALUES ('maintenance','false','old-admin','old')")
      await h.store.save({ ...command, patch: { maintenance: false } })
      expect(await h.database.query('SELECT updated_by,updated_at FROM settings')).toEqual([{ updated_by: 'old-admin', updated_at: 'old' }])
      expect(await h.database.query('SELECT id FROM admin_audit')).toHaveLength(2)
    } finally { await h.close() }
  })
  it.each(['{bad', '123'])('坏已知值%s零写安全报键', async (value) => {
    const h = await setup()
    try {
      await h.database.execute("INSERT INTO settings VALUES ('maintenance',$1,NULL,'old')", [value])
      await expect(h.store.save(command)).rejects.toThrow('Invalid stored setting maintenance')
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: 'initial' }])
    } finally { await h.close() }
  })
  it.each(['missing', 'corrupt'])('版本state%s明确失败不写入', async (kind) => {
    const h = await setup()
    try {
      await h.database.execute('DELETE FROM settings_state')
      if (kind === 'corrupt') {
        // 明确模拟已损坏schema，不修改正式迁移的约束。
        await h.database.execute('DROP TABLE settings_state')
        await h.database.execute('CREATE TABLE settings_state(id INTEGER,revision JSON)')
        await h.database.execute("INSERT INTO settings_state VALUES (1,'42'::json)")
      }
      await expect(h.store.save(command)).rejects.toThrow('Invalid settings revision')
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  it('两连接真实等待设置锁，锁后读取before且第二审计from等第一to', async () => {
    const h = await setup(), blocker = await h.pool!.connect()
    let pending: Promise<unknown> | undefined
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT pg_advisory_xact_lock($1,$2)', [0x53545447, 1])
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      pending = Promise.all([
        h.store.save({ ...command, patch: { generationDailyCap: 1 } }),
        h.store.save({ ...command, patch: { generationDailyCap: 2 } }),
      ])
      let waiting = false
      for (let i = 0; i < 100 && !waiting; i++) {
        const result = await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])
        waiting = result.rowCount === 2
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      await blocker.query("INSERT INTO settings VALUES ('generationDailyCap','9',NULL,'blocker')")
      await blocker.query('COMMIT')
      await pending
      const audits = await h.database.query<{ id: string; detail: string }>('SELECT id,detail FROM admin_audit ORDER BY ctid')
      expect(audits).toHaveLength(2)
      const details = audits.map((audit) => JSON.parse(audit.detail).generationDailyCap)
      expect(details[0].from).toBe(9)
      expect(details[1].from).toBe(details[0].to)
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: audits[1].id }])
    } finally {
      await blocker.query('ROLLBACK'); blocker.release()
      try { if (pending) await pending } finally { await h.close() }
    }
  })
  it.each(['check', 'unique'])('真实尾部%s失败保留原对象和stack，全部设置审计版本回滚', async (kind) => {
    const h = await setup()
    try {
      if (kind === 'check') await h.database.execute("ALTER TABLE settings_state ADD CONSTRAINT settings_tail_check CHECK(revision='initial')")
      else {
        await h.database.execute('CREATE TABLE revision_unique(value TEXT UNIQUE)')
        await h.database.execute("INSERT INTO revision_unique VALUES ('taken')")
        await h.database.execute("CREATE FUNCTION reject_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO revision_unique VALUES ('taken'); RETURN NEW; END $$")
        await h.database.execute('CREATE TRIGGER reject_revision BEFORE UPDATE ON settings_state FOR EACH ROW EXECUTE FUNCTION reject_revision()')
      }
      await expect(h.store.save({ ...command, patch: { maintenance: true, generationDailyCap: 2 } })).rejects.toSatisfy((error: unknown) => error === h.original())
      expect(h.original()).toBeInstanceOf(Error)
      expect((h.original() as Error).stack).toContain(kind === 'check' ? 'settings_tail_check' : 'revision_unique_value_key')
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: 'initial' }])
    } finally { await h.close() }
  })
  it('真实旧auditID碰撞整批回滚，noop不生成新审计也不借旧行写入', async () => {
    const h = await setup()
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
      if (array instanceof Uint8Array) array.fill(0)
      return array
    })
    try {
      const auditId = createId('aud')
      await h.database.execute("INSERT INTO admin_audit VALUES ($1,'admin','settings.update','settings','runtime','{}','old')", [auditId])
      await expect(h.store.save(command)).rejects.toSatisfy((error: unknown) => error === h.original())
      expect(h.original()).toMatchObject({ code: '23505', constraint: 'admin_audit_pkey' })
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: 'initial' }])
      expect(await h.store.save({ ...command, patch: { maintenance: false } })).toEqual({ changed: false, revision: 'initial' })
      expect(await h.database.query('SELECT id,created_at FROM admin_audit')).toEqual([{ id: auditId, created_at: 'old' }])
    } finally { random.mockRestore(); await h.close() }
  })
})
