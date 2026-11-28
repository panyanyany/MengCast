import { expect, it } from 'vitest'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { createD1MediaGcStore } from '../../src/server/platform/database/d1-media-gc-store'
import type { MediaGcPrefix } from '../../src/server/media-gc-store'

const prefixes: MediaGcPrefix[] = ['uploads/', 'outputs/']

/** 每次新建原生store读取持久状态，不以模块缓存或手动调用runner代替scheduled。 */
async function states(env: Env) {
  return Promise.all(prefixes.map(prefix => createD1MediaGcStore(env.DB).read(prefix)))
}

/** 真实R2完整清单仅用于断言；产品必须自行每前缀只扫90个对象。 */
async function listed(env: Env, prefix: MediaGcPrefix) {
  const result = await env.MEDIA.list({ prefix, limit: 1000 })
  expect(result.truncated).toBe(false)
  return result.objects.map(object => object.key).sort()
}

it('默认Workers GC独立于失败维护，每前缀有界跨页、保护当前引用并重扫尾页latePUT', async () => {
  const f = await setupTakedownRuntimeFixture()
  const liveUpload = 'uploads/000-live/original'
  const canonical = ['outputs/gc-owner/gc-queued.mp4', 'outputs/gc-owner/gc-queued-share.jpg']
  const isolated = ['templates/gc/original', 'backups/gc/keep']
  const orphans = prefixes.map(prefix => Array.from({ length: 96 }, (_, index) => `${prefix}gc-orphan/${String(index).padStart(3, '0')}`))
  try {
    // 旧维护在删除过期session处真实原生失败；独立GC仍须推进两个前缀。
    await f.seedExpiredSession(true)
    const now = new Date().toISOString()
    await f.env.DB.batch([
      f.env.DB.prepare('INSERT INTO users(id,email,created_at) VALUES (?,?,?)')
        .bind('gc-owner', 'gc-owner@example.test', now),
      f.env.DB.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
        VALUES ('gc-upload','gc-owner',?,'image/png',1,?)`).bind(liveUpload, now),
      // queued尚未写回output指针，固定writer键仍受保护，不能当作孤儿删除。
      f.env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,
        credits_cost,upload_id,provider,status,created_at,updated_at)
        VALUES ('gc-queued','gc-owner','default','short',5,0,'gc-upload','mock','queued',?,?)`).bind(now, now),
    ])
    for (const key of [liveUpload, ...canonical, ...isolated, ...orphans.flat()]) await f.env.MEDIA.put(key, key)
    const before = await states(f.env)
    expect(before).toEqual(prefixes.map(prefix => ({ prefix, cursor: null, revision: 0 })))
    const previous = await Promise.all(prefixes.map(prefix => listed(f.env, prefix)))

    const firstOutcome = await f.scheduled()
    expect(['ok', 'exception']).toContain(firstOutcome.outcome)
    // 等待明确持久游标条件，不能以固定sleep或scheduled提前返回推断后台完成。
    await expect.poll(async () => (await states(f.env)).map(state => state.revision), { timeout: 8000 }).toEqual([1, 1])
    const first = await states(f.env)
    expect(first.every(state => typeof state.cursor === 'string' && state.cursor.length > 0)).toBe(true)
    const afterFirst = await Promise.all(prefixes.map(prefix => listed(f.env, prefix)))
    for (let index = 0; index < prefixes.length; index++) {
      const removed = previous[index].filter(key => !afterFirst[index].includes(key))
      expect(removed.length).toBeGreaterThan(0)
      expect(removed.length).toBeLessThanOrEqual(90)
      expect(orphans[index].some(key => afterFirst[index].includes(key))).toBe(true)
    }
    // 新factory仍读到相同非NULL游标，下一scheduled须从持久页继续。
    expect(await states(f.env)).toEqual(first)
    await f.scheduled()
    await expect.poll(async () => (await states(f.env)).map(state => state.revision), { timeout: 8000 }).toEqual([2, 2])
    expect(await states(f.env)).toEqual(prefixes.map(prefix => ({ prefix, cursor: null, revision: 2 })))
    const afterSecond = await Promise.all(prefixes.map(prefix => listed(f.env, prefix)))
    for (let index = 0; index < prefixes.length; index++) {
      expect(afterFirst[index].filter(key => !afterSecond[index].includes(key)).length).toBeLessThanOrEqual(90)
      expect(orphans[index].filter(key => afterSecond[index].includes(key))).toEqual([])
    }
    expect(afterSecond).toEqual([[liveUpload], [...canonical].sort()])

    // 尾页NULL不是永久完成：模拟迟到写入，下一轮从头回收且不误删合法键。
    const late = ['uploads/gc-late', 'outputs/gc-late']
    for (const key of late) await f.env.MEDIA.put(key, 'late-object')
    await f.scheduled()
    await expect.poll(async () => (await states(f.env)).map(state => state.revision), { timeout: 8000 }).toEqual([3, 3])
    expect(await states(f.env)).toEqual(prefixes.map(prefix => ({ prefix, cursor: null, revision: 3 })))
    for (const key of late) expect(await f.env.MEDIA.get(key)).toBeNull()
    for (const key of [liveUpload, ...canonical, ...isolated]) expect(await (await f.env.MEDIA.get(key))?.text()).toBe(key)
    expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
    expect(await f.session()).not.toBeNull()
  } finally { await f.close() }
})
