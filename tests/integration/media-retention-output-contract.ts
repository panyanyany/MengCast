import { describe, expect, it } from 'vitest'
import type { MediaRetentionOutputStore } from '../../src/server/media-retention-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionOutputFixture, expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { assertRetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionOutputFixture>>
export type RetentionOutputNative = Pick<Fixture['h'], 'd1' | 'pool'>
export type RetentionOutputFactory = (native: RetentionOutputNative) => MediaRetentionOutputStore

/** 每例独占真实库；只接后继原生工厂，不提供认领替身。 */
async function usingFixture(backend: BusinessBackend, factory: RetentionOutputFactory,
  run: (f: Fixture, store: MediaRetentionOutputStore) => Promise<void>, hash: string | null = null) {
  const f = await setupMediaRetentionOutputFixture(backend, hash)
  try { await run(f, factory(f.h)) } finally { await f.h.close() }
}

/** 只注册共享结构；业务红绿由两库实现叶执行，不在本叶注册假store。 */
export function registerMediaRetentionOutputContract(backend: BusinessBackend, factory: RetentionOutputFactory) {
  describe(`${backend}成片保留期原子认领`, () => {
    for (const hash of [null, 'known-hash', '']) it(`hash=${String(hash)}冻结完整计划，只失效自身`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.claimOutput(f.command)).toEqual({ kind: 'prepared', ...f.plan })
        await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
      }, hash)
    })

    for (const variant of [
      { name: '空output', outputKey: '', posterKey: 'outputs/owner/source-share.jpg' },
      { name: 'NULL poster', outputKey: 'outputs/owner/source.mp4', posterKey: null },
      { name: '空poster', outputKey: 'outputs/owner/source.mp4', posterKey: '' },
      { name: '双空键', outputKey: '', posterKey: '' },
    ]) it(`${variant.name}原样冻结，不以真假值丢失物理责任`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const p = (i: number) => f.h.d1 ? '?' : `$${i}`
        // 明确历史变体；不把空键冒充真实对象存储可写键。
        await f.h.database.execute(`UPDATE generations SET output_r2_key=${p(1)},share_poster_key=${p(2)} WHERE id='source'`,
          [variant.outputKey, variant.posterKey])
        const before = { ...f.before, generations: f.before.generations.map(row => row.id === 'source'
          ? { ...row, output_r2_key: variant.outputKey, share_poster_key: variant.posterKey } : row) }
        const plan = expectedRetentionOutputPlan({ ...f.source, outputKey: variant.outputKey,
          posterKey: variant.posterKey }, f.now)
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        expect(await store.claimOutput(f.command)).toEqual({ kind: 'prepared', ...plan })
        await assertRetentionRaceSnapshot(f, withRetentionOutputClaim(before, plan), Object.values(f.keys))
      })
    })

    for (const variant of ['missing-upload', 'empty-upload-id', 'cross-owner'] as const) {
      it(`${variant}保留真实关联，缺行只令hash未知且不限制upload owner`, async () => {
        await usingFixture(backend, factory, async (f, store) => {
          let before = f.before
          let source = f.source
          if (variant === 'missing-upload') {
            // schema没有上传外键；模拟可信历史缺行，生成关联本身仍保留。
            await f.h.database.execute("DELETE FROM uploads WHERE id='upload'")
            before = { ...before, uploads: before.uploads.filter(row => row.id !== 'upload') }
            source = { ...source, hash: null }
          } else if (variant === 'empty-upload-id') {
            await f.h.database.execute("UPDATE generations SET upload_id='' WHERE id='source'")
            before = { ...before, generations: before.generations.map(row => row.id === 'source'
              ? { ...row, upload_id: '' } : row) }
            source = { ...source, uploadId: '', hash: null }
          } else {
            await f.h.database.execute("UPDATE generations SET upload_id='other-upload' WHERE id='source'")
            await f.h.database.execute("UPDATE uploads SET sha256='other-known-hash' WHERE id='other-upload'")
            before = { ...before, generations: before.generations.map(row => row.id === 'source'
              ? { ...row, upload_id: 'other-upload' } : row),
            uploads: before.uploads.map(row => row.id === 'other-upload'
              ? { ...row, sha256: 'other-known-hash' } : row) }
            source = { ...source, uploadId: 'other-upload', hash: 'other-known-hash' }
          }
          const plan = expectedRetentionOutputPlan(source, f.now)
          await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
          expect(await store.claimOutput(f.command)).toEqual({ kind: 'prepared', ...plan })
          await assertRetentionRaceSnapshot(f, withRetentionOutputClaim(before, plan), Object.values(f.keys))
        }, 'known-hash')
      })
    }

    for (const variant of [
      { name: 'cutoff相等', field: 'completed_at', value: '2035-01-11T00:00:00.000Z' },
      { name: 'cutoff更新', field: 'completed_at', value: '2035-01-12T00:00:00.000Z' },
      { name: '无完成时间', field: 'completed_at', value: null },
      { name: '无output', field: 'output_r2_key', value: null },
      { name: 'queued', field: 'status', value: 'queued' },
      { name: 'processing', field: 'status', value: 'processing' },
      { name: 'failed', field: 'status', value: 'failed' },
      { name: 'removed', field: 'removed_at', value: '2035-02-01T00:00:00.000Z' },
      { name: 'expired', field: 'expired_at', value: '2035-02-01T00:00:00.000Z' },
    ]) it(`${variant.name}不合格且全十七表零写`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        // 字段名仅取上方固定合同表，不接受外部输入。
        await f.h.database.execute(`UPDATE generations SET ${variant.field}=${f.h.d1 ? '?' : '$1'} WHERE id='source'`,
          [variant.value])
        const before = { ...f.before, generations: f.before.generations.map(row => row.id === 'source'
          ? { ...row, [variant.field]: variant.value } : row) }
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        expect(await store.claimOutput(f.command)).toEqual({ kind: 'ineligible' })
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
      })
    })

    it('缺生成不合格，不创建空计划或影响隔离账户', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.claimOutput({ ...f.command, generationId: 'missing' })).toEqual({ kind: 'ineligible' })
        await assertRetentionRaceSnapshot(f, f.before, Object.values(f.keys))
      })
    })

    it('重建工厂改变时钟和截止仍优先返回首次prepared，全表不重冻', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.claimOutput(f.command)).toEqual({ kind: 'prepared', ...f.plan })
        await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
        expect(await factory(f.h).claimOutput({ ...f.command,
          now: '2036-01-01T00:00:00.000Z', eligibleBefore: '2000-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', ...f.plan })
        await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
      })
    })

    it('实际deleteOwned删除来源后已有计划仍可重放，不新查缺行资格或重冻', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.claimOutput(f.command)).toEqual({ kind: 'prepared', ...f.plan })
        await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
        // 真实数据库访问能力删除生成；不冒充账号注销或物理对象删除流程。
        expect(await f.native.access.deleteOwned({ generationId: 'source', userId: 'owner', now: f.now })).toBe(true)
        const expected = { ...f.expectedClaim,
          generations: f.expectedClaim.generations.filter(row => row.id !== 'source') }
        await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
        expect(await factory(f.h).claimOutput({ ...f.command,
          now: '2036-01-01T00:00:00.000Z', eligibleBefore: '2000-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', ...f.plan })
        await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
      }, 'known-hash')
    })
  })
}
