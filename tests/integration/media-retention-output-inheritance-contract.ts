import { describe, expect, it } from 'vitest'
import type { MediaCleanupCaptureStore, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionOutputInheritanceFixture, expectedRetentionOutputInheritedTargets,
  expectedRetentionOutputCapture } from './media-retention-output-inheritance-fixture'
import { expectedRetentionOutputPlan, withRetentionOutputClaim } from './media-retention-output-fixture'
import { assertRetentionRaceSnapshot, type RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionOutputInheritanceFixture>>
export type RetentionOutputInheritanceFactory = (native: Pick<Fixture['h'], 'd1' | 'pool'>) => MediaCleanupCaptureStore
const old = '2035-01-01T00:00:00.000Z'
const removed = '2035-02-10T01:00:00.000Z'

/** 历史只修改明确的非金融列；返回期望由调用方预先给出的字段组合。 */
async function history(f: Fixture, before: RetentionRaceSnapshot,
  table: 'generations' | 'uploads' | 'media_cleanup_operations' | 'media_cleanup_targets',
  id: string, fields: Record<string, string | number | null>) {
  const columns = Object.keys(fields)
  const p = (i: number) => f.h.d1 ? '?' : `$${i}`
  const key = table === 'media_cleanup_targets' ? 'operation_id' : 'id'
  await f.h.database.execute(`UPDATE ${table} SET ${columns.map((c, i) => `${c}=${p(i + 1)}`).join(',')}
    WHERE ${key}=${p(columns.length + 1)}`, [...Object.values(fields), id])
  return { ...before, [table]: before[table].map(row => row[key] === id ? { ...row, ...fields } : row) }
}

/** 每次都核完整返回与十七表；不拿actual捕获结果回填任何期望字段。 */
async function capture(f: Fixture, factory: RetentionOutputInheritanceFactory,
  before: RetentionRaceSnapshot, targets = expectedRetentionOutputInheritedTargets(),
  changed = { uploadIds: [f.ids.upload], generationIds: [f.ids.generation] }, keys = Object.values(f.keys)) {
  await assertRetentionRaceSnapshot(f, before, keys)
  const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
  const ordered = [...targets].sort((a, b) => a.kind.localeCompare(b.kind) || a.target_id.localeCompare(b.target_id))
  expect(await factory(f.h).captureReport(f.captureCommand)).toEqual({ kind: 'prepared', operation, targets: ordered })
  const expected = expectedRetentionOutputCapture(f, before, targets, changed)
  await assertRetentionRaceSnapshot(f, expected, keys)
  for (const user of expected.users) expect(user.credits).toBe(10)
  return expected
}

/** 复用已经真实扣费的隔离任务，再真实完成、分享、认领；不新增或伪造账务。 */
async function extraDonor(f: Fixture, before: RetentionRaceSnapshot,
  relation: 'same-upload' | 'hash' | 'different' | 'null', hash: string | null) {
  const uploadId = relation === 'same-upload' ? f.ids.upload : f.ids.otherUpload
  const source = { id: f.ids.otherGeneration, userId: f.ids.otherOwner, uploadId, hash,
    outputKey: 'outputs/other/inherited.mp4', posterKey: 'outputs/other/inherited.jpg' }
  let expected = await history(f, before, 'uploads', uploadId, { sha256: hash })
  expected = await history(f, expected, 'generations', source.id,
    { upload_id: uploadId, status: 'processing', created_at: old, updated_at: old })
  expect(await f.native.completion.complete({ generationId: source.id, userId: source.userId,
    outputKey: source.outputKey, costCents: 7, now: old })).toBe(true)
  expect(await f.native.access.saveShare({ generationId: source.id, userId: source.userId,
    shareId: 'extra-retention-share', posterKey: source.posterKey, now: old })).toBe(true)
  expected = { ...expected, generations: expected.generations.map(row => row.id === source.id
    ? { ...row, status: 'succeeded', output_r2_key: source.outputKey, provider_cost_cents: 7,
      completed_at: old, updated_at: old, share_id: 'extra-retention-share', shared_at: old, share_poster_key: source.posterKey } : row) }
  f.present.add(source.outputKey)
  f.present.add(source.posterKey)
  const keys = [...Object.values(f.keys), source.outputKey, source.posterKey]
  const donor = expectedRetentionOutputPlan(source, f.now)
  expect(await f.native.retention.claimOutput({ generationId: source.id, eligibleBefore: f.outputBefore, now: f.now }))
    .toEqual({ kind: 'prepared', ...donor })
  expected = withRetentionOutputClaim(expected, donor)
  await assertRetentionRaceSnapshot(f, expected, keys)
  const target: MediaCleanupTargetRow = { operation_id: f.operation.id, kind: 'generation', target_id: source.id,
    user_id: source.userId, r2_key: source.outputKey, poster_key: source.posterKey,
    refund_required: 0, notify_owner: 0, captured_live: 0 }
  return { source, donor, expected, target, keys }
}

/** 合同仅声明；真实适配器在后继注册运行，collect不能冒称业务green。 */
export function registerMediaRetentionOutputInheritanceContract(backend: BusinessBackend,
  factory: RetentionOutputInheritanceFactory) {
  describe(`${backend}成片责任继承正向合同`, () => {
    for (const hash of [null, 'known-hash', '']) {
      it(`同gen/upload冻结关系hash=${String(hash)}，保双键/share/expired和live分类`, async () => {
        const f = await setupMediaRetentionOutputInheritanceFixture(backend, hash)
        try { await capture(f, factory, f.before) } finally { await f.h.close() }
      })
    }

    for (const keys of ['both-null', 'output-null', 'poster-null', 'empty'] as const) {
      it(`${keys}只补NULL双键，通知沿当前CASE且不重写当前指针`, async () => {
        const f = await setupMediaRetentionOutputInheritanceFixture(backend)
        try {
          let before = f.before
          const fields: Record<string, string | null> = keys === 'both-null' ? { output_r2_key: null, share_poster_key: null }
            : keys === 'output-null' ? { output_r2_key: null }
              : keys === 'poster-null' ? { share_poster_key: null } : { output_r2_key: '', share_poster_key: '' }
          if (keys === 'empty') {
            // 空串为合法已知冻结值；整套历史同时一致，不能借它测试矛盾计划的成功。
            before = await history(f, before, 'media_cleanup_operations', f.donor.operation.id, { source_r2_key: '' })
            before = await history(f, before, 'media_cleanup_targets', f.donor.operation.id, { r2_key: '', poster_key: '' })
          }
          before = await history(f, before, 'generations', f.ids.generation, fields)
          const targets = expectedRetentionOutputInheritedTargets().map(t => t.kind === 'generation'
            ? { ...t, r2_key: keys === 'empty' ? '' : t.r2_key, poster_key: keys === 'empty' ? '' : t.poster_key,
              notify_owner: keys === 'both-null' || keys === 'output-null' || keys === 'empty' ? 0 as const : 1 as const } : t)
          await capture(f, factory, before, targets)
        } finally { await f.h.close() }
      })
    }

    for (const state of ['missing', 'removed'] as const) {
      it(`${state}来源沿冻结双键继承0/0/0，旧removed时间保持`, async () => {
        const f = await setupMediaRetentionOutputInheritanceFixture(backend, 'known-hash')
        try {
          let before = f.before
          if (state === 'missing') {
            await f.h.database.execute(`DELETE FROM generations WHERE id=${f.h.d1 ? '?' : '$1'}`, [f.ids.generation])
            before = { ...before, generations: before.generations.filter(row => row.id !== f.ids.generation) }
          } else before = await history(f, before, 'generations', f.ids.generation,
            { removed_at: removed, updated_at: removed, output_r2_key: null, share_poster_key: null })
          const targets = expectedRetentionOutputInheritedTargets().map(t => t.kind === 'generation'
            ? { ...t, notify_owner: 0 as const, captured_live: 0 as const } : t)
          await capture(f, factory, before, targets, { uploadIds: [f.ids.upload], generationIds: [] })
        } finally { await f.h.close() }
      })
    }

    for (const relation of ['same-upload', 'hash', 'different', 'null'] as const) {
      for (const hash of relation === 'hash' ? ['known-hash', ''] : [relation === 'null' ? null : 'known-hash']) {
        it(`${relation}/${String(hash)}实际跨owner成片donor，NULL不扩散且空hash可关联`, async () => {
          const f = await setupMediaRetentionOutputInheritanceFixture(backend, hash)
          try {
            const extra = await extraDonor(f, f.before, relation, relation === 'different' ? 'different-hash' : hash)
            const related = relation === 'same-upload' || relation === 'hash'
            const targets = expectedRetentionOutputInheritedTargets()
            if (related) {
              targets.push({ ...extra.target, notify_owner: 1, captured_live: 1 })
              if (relation === 'hash') targets.push({ operation_id: f.operation.id, kind: 'upload',
                target_id: f.ids.otherUpload, user_id: f.ids.otherOwner, r2_key: f.keys.otherUpload,
                poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 })
            }
            await capture(f, factory, extra.expected, targets,
              { uploadIds: relation === 'hash' ? [f.ids.upload, f.ids.otherUpload] : [f.ids.upload],
                generationIds: related ? [f.ids.generation, f.ids.otherGeneration] : [f.ids.generation] }, extra.keys)
          } finally { await f.h.close() }
        })
      }
    }

    it('冻结hash关联不反查当前upload重授资格，跨owner作者不要求上传归属相等', async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend, 'known-hash')
      try {
        const extra = await extraDonor(f, f.before, 'hash', 'known-hash')
        let before = await history(f, extra.expected, 'uploads', f.ids.otherUpload,
          { sha256: 'changed-current-hash', user_id: f.ids.owner })
        before = await history(f, before, 'generations', f.ids.otherGeneration, { removed_at: removed, updated_at: removed })
        await capture(f, factory, before, [...expectedRetentionOutputInheritedTargets(), extra.target],
          { uploadIds: [f.ids.upload], generationIds: [f.ids.generation] }, extra.keys)
      } finally { await f.h.close() }
    })

    it('原upload已删除仍沿冻结gen/upload责任，不反查上传重授hash资格', async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend, 'known-hash')
      try {
        await f.h.database.execute(`DELETE FROM uploads WHERE id=${f.h.d1 ? '?' : '$1'}`, [f.ids.upload])
        const before = { ...f.before, uploads: f.before.uploads.filter(row => row.id !== f.ids.upload) }
        const targets = expectedRetentionOutputInheritedTargets().map(t => t.kind === 'upload'
          ? { ...t, captured_live: 0 as const } : t)
        await capture(f, factory, before, targets, { uploadIds: [], generationIds: [f.ids.generation] })
      } finally { await f.h.close() }
    })

    for (const exclusion of ['completed', 'report-namespace'] as const) {
      it(`${exclusion}明确历史不获得output待继承身份`, async () => {
        const f = await setupMediaRetentionOutputInheritanceFixture(backend)
        try {
          let before = await history(f, f.before, 'generations', f.ids.generation,
            { removed_at: removed, updated_at: removed, output_r2_key: null, share_poster_key: null })
          if (exclusion === 'completed') {
            before = await history(f, before, 'media_cleanup_operations', f.donor.operation.id,
              { status: 'completed', completed_at: removed })
          } else {
            // 明确旧report编号异常改kind，复制全部字面列后删原A，绝不伪造有效output身份。
            const operation = { ...f.donor.operation, id: 'report:legacy-output-kind' }
            const target = { ...f.donor.targets[0]!, operation_id: operation.id }
            for (const [table, row] of [['media_cleanup_operations', operation], ['media_cleanup_targets', target]] as const) {
              const columns = Object.keys(row)
              await f.h.database.execute(`INSERT INTO ${table} (${columns.join(',')}) VALUES
                (${columns.map((_, i) => f.h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(row))
            }
            for (const [table, column] of [['media_cleanup_targets', 'operation_id'], ['media_cleanup_operations', 'id']]) {
              await f.h.database.execute(`DELETE FROM ${table} WHERE ${column}=${f.h.d1 ? '?' : '$1'}`, [f.donor.operation.id])
            }
            before = { ...before,
              media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === f.donor.operation.id ? operation : row),
              media_cleanup_targets: before.media_cleanup_targets.map(row => row.operation_id === f.donor.operation.id ? target : row) }
          }
          await capture(f, factory, before, expectedRetentionOutputInheritedTargets().filter(t => t.kind === 'upload'),
            { uploadIds: [f.ids.upload], generationIds: [] })
        } finally { await f.h.close() }
      })
    }

    it('B prepared新工厂重放不扩后来donor/新hash，不改首次时间和整个计划', async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend, 'known-hash')
      try {
        const targets = expectedRetentionOutputInheritedTargets()
        const captured = await capture(f, factory, f.before, targets)
        const extra = await extraDonor(f, captured, 'different', 'later-hash')
        const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
        expect(await factory(f.h).captureReport({ operationId: f.operation.id,
          sha256: 'later-hash', now: '2035-03-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', operation, targets })
        await assertRetentionRaceSnapshot(f, extra.expected, extra.keys)
      } finally { await f.h.close() }
    })
  })
}
