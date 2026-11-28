import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, getSettings } from '../../src/server/settings'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

/** 两个服务共享真实库；Map只确定性模拟缓存，不代表Redis或外部网络证据。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
  const saves = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
  const entries = new Map<string, string>()
  const cache = { get: vi.fn(async (key: string) => entries.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, _ttlSeconds?: number) => { entries.set(key, value) }),
    delete: vi.fn(async (key: string) => { entries.delete(key) }) }
  return { ...h, store, entries, cache, deps: { store, cache },
    save: (patch: unknown) => saves.save({ adminId: 'admin', patch, now: '2026-10-27' }) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 设置版本缓存`, () => {
  it('缺行默认、合法覆盖与命中均正确；无变化不换版本，缓存只有原始覆盖值和60秒TTL', async () => {
    const h = await setup(backend)
    try {
      h.entries.set('settings:v1', '{"maintenance":true}')
      expect(await getSettings(h.deps)).toEqual(DEFAULT_SETTINGS)
      expect(h.entries.get('settings:v2:initial')).toBe('{}')
      const saved = await h.save({ maintenance: true, 'announcement.zh': '新公告' })
      expect((await getSettings(h.deps)).maintenance).toBe(true)
      const key = `settings:v2:${saved.revision}`
      expect(JSON.parse(h.entries.get(key)!)).toEqual({ maintenance: true, 'announcement.zh': '新公告' })
      expect(h.cache.put).toHaveBeenLastCalledWith(key, expect.any(String), 60)
      expect(await h.save({ maintenance: true })).toEqual({ changed: false, revision: saved.revision })
      expect((await getSettings({ store: h.store, cache: h.cache }))['announcement.zh']).toBe('新公告')
      expect(h.cache.put).toHaveBeenCalledTimes(2)
      expect(h.entries.get('settings:v1')).toBe('{"maintenance":true}')
    } finally { await h.close() }
  })

  it('旧快照暂停后新服务保存并填缓存，旧回填恢复也不能覆盖新版本', async () => {
    const h = await setup(backend)
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    let ready!: () => void
    const captured = new Promise<void>(resolve => { ready = resolve })
    const old = getSettings({ cache: h.cache, store: { ...h.store, async readSnapshot() {
      const snapshot = await h.store.readSnapshot()
      ready()
      await paused
      return snapshot
    } } })
    try {
      await captured
      const saved = await h.save({ maintenance: true })
      expect((await getSettings(h.deps)).maintenance).toBe(true)
      resume()
      expect((await old).maintenance).toBe(false)
      expect(h.entries.get('settings:v2:initial')).toBe('{}')
      expect(JSON.parse(h.entries.get(`settings:v2:${saved.revision}`)!)).toEqual({ maintenance: true })
      expect((await getSettings(h.deps)).maintenance).toBe(true)
    } finally { resume(); await old; await h.close() }
  })

  it('readRevision后保存、snapshot前换版，只填快照新版本键', async () => {
    const h = await setup(backend)
    try {
      const deps = { cache: h.cache, store: { ...h.store, async readSnapshot() {
        await h.save({ checkoutPaused: true })
        return h.store.readSnapshot()
      } } }
      expect((await getSettings(deps)).checkoutPaused).toBe(true)
      expect(h.entries.has('settings:v2:initial')).toBe(false)
      expect(h.entries.has(`settings:v2:${await h.store.readRevision()}`)).toBe(true)
    } finally { await h.close() }
  })

  it('缓存不固化未设置字段的默认值', async () => {
    const h = await setup(backend)
    const before = DEFAULT_SETTINGS.maintenance
    try {
      expect((await getSettings(h.deps)).maintenance).toBe(before)
      DEFAULT_SETTINGS.maintenance = !before
      expect((await getSettings(h.deps)).maintenance).toBe(!before)
      expect(h.entries.get('settings:v2:initial')).toBe('{}')
    } finally { DEFAULT_SETTINGS.maintenance = before; await h.close() }
  })

  it('坏缓存JSON、null、数组、标量和已知非法值不回退，错误不泄露原值或cause', async () => {
    const h = await setup(backend)
    try {
      for (const raw of ['{"PRIVATE_VALUE":', 'null', '[]', 'false', '"PRIVATE_VALUE"', '{"maintenance":"PRIVATE_VALUE"}']) {
        h.entries.set('settings:v2:initial', raw)
        let caught: unknown
        try { await getSettings(h.deps) } catch (error) { caught = error }
        expect(caught).toBeInstanceOf(Error)
        expect(String((caught as Error).stack)).not.toContain('PRIVATE_VALUE')
        expect(caught).not.toHaveProperty('cause')
      }
      expect(h.cache.put).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it('坏数据库原值明确报键且不缓存；未知已删除键在解析前忽略', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO settings VALUES ('removed','{PRIVATE_VALUE',NULL,'old')")
      expect(await getSettings(h.deps)).toEqual(DEFAULT_SETTINGS)
      h.entries.clear()
      await h.database.execute("INSERT INTO settings VALUES ('maintenance','{PRIVATE_VALUE',NULL,'old')")
      await expect(getSettings(h.deps)).rejects.toThrow('Invalid stored setting maintenance: invalid JSON')
      expect(h.entries.size).toBe(0)
    } finally { await h.close() }
  })

  it('即使命中，权威版本真实数据库故障仍原对象上抛；缓存读写错误也不兜底', async () => {
    const h = await setup(backend)
    try {
      const readFailure = new Error('Cache transport failed')
      h.cache.get.mockRejectedValueOnce(readFailure)
      await expect(getSettings(h.deps)).rejects.toBe(readFailure)
      const writeFailure = new Error('Cache write failed')
      h.cache.put.mockRejectedValueOnce(writeFailure)
      await expect(getSettings(h.deps)).rejects.toBe(writeFailure)
      expect(h.entries.size).toBe(0)
      h.entries.set('settings:v2:initial', '{}')
      await h.database.execute('ALTER TABLE settings_state RENAME TO unavailable_state')
      let original: unknown
      const readRevision = h.store.readRevision
      h.store.readRevision = async () => { try { return await readRevision() } catch (error) { original = error; throw error } }
      let caught: unknown
      try { await getSettings(h.deps) } catch (error) { caught = error }
      expect(original).toBeInstanceOf(Error)
      expect(caught).toBe(original)
      expect((caught as Error).stack).toBe((original as Error).stack)
    } finally { await h.close() }
  })
})
