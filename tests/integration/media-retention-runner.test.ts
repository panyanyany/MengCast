import { describe, expect, it, vi } from 'vitest'
import { runMediaRetention } from '../../src/server/media-retention'
import { createD1MediaRetention, createPostgresMediaRetention } from '../../src/server/platform/database/media-retention'
import { setupMediaRetentionFixture } from './media-retention-fixture'

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} actual retention runner`, () => {
  it('原生认领、逐键删除与完成只计本用户新赢家，重放不重复，三账和隔离数据保持', async () => {
    const f = await setupMediaRetentionFixture(backend)
    const deleted: string[] = []
    try {
      const objects = { async delete(key: string) { deleted.push(key); f.present.delete(key) } }
      const deps = f.h.d1 ? createD1MediaRetention(f.h.d1, objects, { userId: f.ids.owner })
        : createPostgresMediaRetention(f.h.pool!, objects, { userId: f.ids.owner })
      const input = { now: f.now, uploadBefore: f.uploadBefore, outputBefore: f.outputBefore }
      expect(await runMediaRetention(deps, input)).toEqual({ uploads: 2, outputs: 1 })
      expect(new Set(deleted)).toEqual(new Set([f.keys.upload, f.keys.pending, f.keys.output, f.keys.poster]))
      const after = await f.snapshot()
      for (const table of Object.keys(f.before)) {
        if (!['uploads', 'generations', 'media_cleanup_operations', 'media_cleanup_targets'].includes(table)) {
          expect(after[table]).toEqual(f.before[table])
        }
      }
      expect(after.media_cleanup_operations).toHaveLength(3)
      expect(after.media_cleanup_operations.every(row => row.status === 'completed' && row.last_attempt_at === f.now)).toBe(true)
      expect(after.generations.find(row => row.id === f.ids.otherGeneration))
        .toEqual(f.before.generations.find(row => row.id === f.ids.otherGeneration))
      expect(f.present.has(f.keys.backup)).toBe(true)
      expect(f.present.has(f.keys.otherUpload)).toBe(true)
      deleted.length = 0
      expect(await runMediaRetention(deps, input)).toEqual({ uploads: 0, outputs: 0 })
      expect(deleted).toEqual([]); expect(await f.snapshot()).toEqual(after)
    } finally { await f.h.close() }
  })

  it('一项对象故障不阻塞其它类别，prepared责任经冷却后重建恢复，关闭新清理仍恢复', async () => {
    const f = await setupMediaRetentionFixture(backend)
    const original = new Error('controlled object failure')
    let broken = true
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const objects = { async delete(key: string) {
        if (broken && key === f.keys.upload) throw original
        f.present.delete(key)
      } }
      const make = () => f.h.d1 ? createD1MediaRetention(f.h.d1, objects, { userId: f.ids.owner })
        : createPostgresMediaRetention(f.h.pool!, objects, { userId: f.ids.owner })
      const result = await runMediaRetention(make(), { now: f.now, uploadBefore: f.uploadBefore,
        outputBefore: f.outputBefore }).catch((error: unknown) => error)
      expect(result).toBeInstanceOf(AggregateError)
      expect((result as AggregateError).errors).toEqual([original])
      const after = await f.snapshot()
      expect(after.media_cleanup_operations.find(row => row.id === `retention_upload:${f.ids.upload}`)?.status).toBe('prepared')
      expect(after.media_cleanup_operations.filter(row => row.status === 'completed')).toHaveLength(2)
      expect(f.present.has(f.keys.output)).toBe(false)
      broken = false
      expect(await runMediaRetention(make(), { now: f.now, uploadBefore: null, outputBefore: null }))
        .toEqual({ uploads: 0, outputs: 0 })
      expect(f.present.has(f.keys.upload)).toBe(true)
      const later = new Date(Date.parse(f.now) + 5 * 60_000).toISOString()
      expect(await runMediaRetention(make(), { now: later, uploadBefore: null, outputBefore: null }))
        .toEqual({ uploads: 1, outputs: 0 })
      expect(f.present.has(f.keys.upload)).toBe(false)
      expect(logged.mock.calls[0]?.[1]).toBe(original)
    } finally { logged.mockRestore(); await f.h.close() }
  })
})
