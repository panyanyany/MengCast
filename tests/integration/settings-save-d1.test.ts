import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createId } from '../../src/server/util'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'

const command = { adminId: 'admin', now: '2026-10-27', patch: { maintenance: true } }
/** 每个场景独占真实SQLite，所有设置变动经原生D1批处理。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  return { ...h, store: createD1SettingsSaveStore(h.d1!) }
}
describe('D1设置原子保存', () => {
  it('多键、数字、布尔及中文JSON审计同批，版本等本次审计ID', async () => {
    const h = await setup()
    try {
      await h.database.execute("INSERT INTO settings VALUES ('legacy.deleted','{bad',NULL,'old')")
      const patch = { maintenance: true, generationDailyCap: 7, 'announcement.zh': '中文公告' }
      const result = await h.store.save({ ...command, patch })
      expect(result.changed).toBe(true)
      const audit = await h.database.first<{ id: string; detail: string; action: string; target_type: string; target_id: string }>('SELECT * FROM admin_audit')
      expect(audit).toMatchObject({ id: result.revision, action: 'settings.update', target_type: 'settings', target_id: 'runtime' })
      expect(JSON.parse(audit!.detail)).toEqual({ maintenance: { from: false, to: true }, generationDailyCap: { from: 0, to: 7 }, 'announcement.zh': { from: '', to: '中文公告' } })
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: result.revision }])
      expect(await h.database.query('SELECT key,value FROM settings ORDER BY key')).toEqual([
        { key: 'announcement.zh', value: '"中文公告"' }, { key: 'generationDailyCap', value: '7' },
        { key: 'legacy.deleted', value: '{bad' }, { key: 'maintenance', value: 'true' },
      ])
    } finally { await h.close() }
  })
  it('默认值删除、无变化不改revision审计或元信息，冗余默认不强制清理', async () => {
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
  it.each(['{bad', '123'])('已知损坏%s安全报键，拒绝全部写入', async (value) => {
    const h = await setup()
    try {
      await h.d1!.prepare("INSERT INTO settings VALUES ('maintenance',?,NULL,'old')").bind(value).run()
      await expect(h.store.save(command)).rejects.toThrow('Invalid stored setting maintenance')
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: 'initial' }])
    } finally { await h.close() }
  })
  it('两个写者预读同版本，第二次审计from是第一次to', async () => {
    const h = await setup()
    try {
      let reads = 0, release!: () => void
      const barrier = new Promise<void>((resolve) => { release = resolve })
      const database = new Proxy(h.d1!, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          const result = await target.batch(statements)
          // 只暂停只读快照batch；save batch在首SELECT后仍含审计与写入。
          if (statements.length === 2 && ++reads <= 2) { if (reads === 2) release(); await barrier }
          return result
        }
        return Reflect.get(target, key)
      } })
      const store = createD1SettingsSaveStore(database)
      await Promise.all([store.save({ ...command, patch: { generationDailyCap: 1 } }), store.save({ ...command, patch: { generationDailyCap: 2 } })])
      const audits = await h.database.query<{ id: string; detail: string }>('SELECT id,detail FROM admin_audit ORDER BY rowid')
      expect(audits).toHaveLength(2)
      const details = audits.map((a) => JSON.parse(a.detail).generationDailyCap)
      expect(details[0].from).toBe(0)
      expect(details[1].from).toBe(details[0].to)
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: audits[1].id }])
    } finally { await h.close() }
  })
  it.each(['insert', 'delete', 'corrupt'])('预读后%s完整known集合CAS重检', async (race) => {
    const h = await setup()
    try {
      if (race === 'delete') await h.database.execute("INSERT INTO settings VALUES ('generationDailyCap','5',NULL,'old')")
      let raced = false
      const store = createD1SettingsSaveStore(new Proxy(h.d1!, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          if (statements.length > 2 && !raced) {
            raced = true
            await h.database.execute(race === 'delete' ? "DELETE FROM settings WHERE key='generationDailyCap'"
              : `INSERT INTO settings VALUES ('generationDailyCap','${race === 'corrupt' ? '{bad' : '5'}',NULL,'race')`)
          }
          return target.batch(statements)
        }
        return Reflect.get(target, key)
      } }))
      if (race === 'corrupt') {
        await expect(store.save(command)).rejects.toThrow('Invalid stored setting generationDailyCap')
        expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
        expect(await h.database.query("SELECT * FROM settings WHERE key='maintenance'")).toEqual([])
      } else {
        expect((await store.save({ ...command, patch: { generationDailyCap: 7 } })).changed).toBe(true)
        const audit = await h.database.first<{ detail: string }>('SELECT detail FROM admin_audit')
        expect(JSON.parse(audit!.detail)).toEqual({ generationDailyCap: { from: race === 'insert' ? 5 : 0, to: 7 } })
        expect(await h.database.query('SELECT id FROM admin_audit')).toHaveLength(1)
      }
    } finally { await h.close() }
  })
  it.each(['check', 'unique'])('真实revision尾%s整体回滚，原对象及stack不被重试吞掉', async (kind) => {
    const h = await setup()
    try {
      if (kind === 'check') await h.database.execute('CREATE TABLE revision_check(ok INTEGER CONSTRAINT settings_tail_check CHECK(ok=1))')
      if (kind === 'unique') await h.database.execute('CREATE TABLE revision_unique(value TEXT UNIQUE)')
      if (kind === 'unique') await h.database.execute("INSERT INTO revision_unique VALUES ('taken')")
      await h.database.execute(`CREATE TRIGGER reject_revision BEFORE UPDATE ON settings_state BEGIN ${kind === 'check' ? "INSERT INTO revision_check VALUES (0)" : "INSERT INTO revision_unique VALUES ('taken')"}; END`)
      let original: unknown
      const store = createD1SettingsSaveStore(new Proxy(h.d1!, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          try { return await target.batch(statements) } catch (error) { original = error; throw error }
        }
        return Reflect.get(target, key)
      } }))
      await expect(store.save({ ...command, patch: { maintenance: true, generationDailyCap: 2 } })).rejects.toSatisfy((error: unknown) => error === original)
      expect(original).toBeInstanceOf(Error)
      expect((original as Error).stack).toContain(kind === 'check' ? 'settings_tail_check' : 'revision_unique.value')
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: 'initial' }])
    } finally { await h.close() }
  })
  it.each(['cas', 'noop'])('旧auditID碰撞在%s时也必须真实唯一失败，不能授权任何写入', async (kind) => {
    const h = await setup()
    const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
      if (array instanceof Uint8Array) array.fill(0)
      return array
    })
    try {
      const auditId = createId('aud')
      await h.d1!.prepare("INSERT INTO admin_audit VALUES (?,'admin','settings.update','settings','runtime','{}','old')").bind(auditId).run()
      let original: unknown
      const store = createD1SettingsSaveStore(new Proxy(h.d1!, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          if (statements.length > 2 && kind === 'cas') await target.prepare("UPDATE settings_state SET revision='race'").run()
          try { return await target.batch(statements) } catch (error) { original = error; throw error }
        }
        return Reflect.get(target, key)
      } }))
      await expect(store.save({ ...command, patch: { maintenance: kind === 'cas' } })).rejects.toSatisfy((error: unknown) => error === original)
      expect((original as Error).stack).toContain('admin_audit.id')
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      expect(await h.database.query('SELECT id,created_at FROM admin_audit')).toEqual([{ id: auditId, created_at: 'old' }])
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: kind === 'cas' ? 'race' : 'initial' }])
    } finally { random.mockRestore(); await h.close() }
  })
  it('持续原生CAS冲突有限失败，缺state亦不能写入', async () => {
    const h = await setup()
    try {
      let revision = 0
      const store = createD1SettingsSaveStore(new Proxy(h.d1!, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          if (statements.length > 2) await target.prepare('UPDATE settings_state SET revision=?').bind(`race-${++revision}`).run()
          return target.batch(statements)
        }
        return Reflect.get(target, key)
      } }))
      await expect(store.save(command)).rejects.toThrow('Concurrent settings update')
      expect(await h.database.query('SELECT revision FROM settings_state')).toEqual([{ revision: 'race-3' }])
      expect(await h.database.query('SELECT * FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT * FROM settings')).toEqual([])
      await h.database.execute('DELETE FROM settings_state')
      await expect(h.store.save(command)).rejects.toThrow('Invalid settings revision')
    } finally { await h.close() }
  })
})
