import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rateLimit } from '../../src/server/platform/workers-http'
import { getSettings } from '../../src/server/platform/workers-settings'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

describe('共用限流与Workers设置缓存接线', () => {
  it('缺失必需限流能力返回503，所有环境均不静默放行', async () => {
    await expect(rateLimit(undefined, 'user')).rejects.toMatchObject({ status: 503, code: 'server_misconfigured' })
  })

  it('明确额度不足返回429，通过时保留原始key', async () => {
    const keys: string[] = []
    const limiter = { async limit({ key }: { key: string }) { keys.push(key); return { success: key === '' } } }
    await expect(rateLimit(limiter, '')).resolves.toBeUndefined()
    await expect(rateLimit(limiter, 'owner')).rejects.toMatchObject({ status: 429, code: 'rate_limited' })
    expect(keys).toEqual(['', 'owner'])
  })

  it('未知限流异常保留原对象及堆栈，不当超额或成功', async () => {
    const failure = new Error('limiter unavailable'), stack = failure.stack
    await expect(rateLimit({ async limit() { throw failure } }, 'owner')).rejects.toBe(failure)
    expect(failure.stack).toBe(stack)
  })

  describe('真实SQLite版本与缓存', () => {
    let sqlite: DatabaseSync
    let db: D1Database
    let kv: ReturnType<typeof kvShim>
    // D1 shim只用于SQLite单元边界，不作为真实Workers或PostgreSQL证据。
    const env = () => ({ DB: db, KV: kv }) as unknown as Env
    beforeEach(() => {
      sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
      db = d1Shim(sqlite) as unknown as D1Database
      kv = kvShim()
    })
    afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

    it('权威revision改变选新版本，适配保留读取cacheTtl和源TTL60秒', async () => {
      sqlite.prepare("INSERT INTO settings(key,value,updated_at) VALUES('maintenance','true','2030')").run()
      kv.store.set('settings:v2:initial', '{"maintenance":false}')
      expect((await getSettings(env())).maintenance).toBe(false)
      sqlite.prepare("UPDATE settings_state SET revision='fresh' WHERE id=1").run()
      const get = vi.spyOn(kv, 'get'), put = vi.spyOn(kv, 'put')
      expect((await getSettings(env())).maintenance).toBe(true)
      expect(get).toHaveBeenCalledWith('settings:v2:fresh', { type: 'text', cacheTtl: 60 })
      expect(put).toHaveBeenCalledWith('settings:v2:fresh', '{"maintenance":true}', { expirationTtl: 60 })
      expect(kv.store.get('settings:v2:initial')).toBe('{"maintenance":false}')
      expect(kv.store.get('settings:v2:fresh')).toBe('{"maintenance":true}')
    })

    for (const raw of ['', '{bad', '{"maintenance":"PRIVATE_VALUE"}', 'null']) {
      it(`已命中损坏缓存${JSON.stringify(raw)}必须失败，不能当未命中重建`, async () => {
        kv.store.set('settings:v2:initial', raw)
        const put = vi.spyOn(kv, 'put')
        let caught: unknown
        try { await getSettings(env()) } catch (error) { caught = error }
        expect(caught).toBeInstanceOf(Error)
        expect(String(caught)).not.toContain('PRIVATE_VALUE')
        expect(put).not.toHaveBeenCalled()
        expect(kv.store.get('settings:v2:initial')).toBe(raw)
      })
    }

    it('数据库损坏已知键报具体键与安全原因，不污染缓存', async () => {
      sqlite.prepare("INSERT INTO settings(key,value,updated_at) VALUES('maintenance','\"PRIVATE_VALUE\"','2030')").run()
      await expect(getSettings(env())).rejects.toThrow('Invalid stored setting maintenance: expected boolean')
      expect(kv.store.size).toBe(0)
    })

    it('有旧缓存也必须先读权威版本，数据库错误不回退缓存', async () => {
      kv.store.set('settings:v2:initial', '{"maintenance":false}')
      const failure = new Error('revision unavailable'), get = vi.spyOn(kv, 'get')
      vi.spyOn(db, 'prepare').mockImplementationOnce(() => { throw failure })
      await expect(getSettings(env())).rejects.toBe(failure)
      expect(get).not.toHaveBeenCalled()
    })

    it('缓存读取与回填异常原样保留，不变成默认设置或成功', async () => {
      const read = new Error('KV read failed'), write = new Error('KV write failed')
      vi.spyOn(kv, 'get').mockRejectedValueOnce(read)
      await expect(getSettings(env())).rejects.toBe(read)
      vi.spyOn(kv, 'put').mockRejectedValueOnce(write)
      await expect(getSettings(env())).rejects.toBe(write)
      expect(kv.store.size).toBe(0)
    })
  })
})
