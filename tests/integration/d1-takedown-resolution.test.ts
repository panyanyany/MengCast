import { afterEach, describe, expect, it, vi } from 'vitest'
import { createD1TakedownResolutionDependencies } from '../../src/server/platform/d1-takedown-resolution'
import { createD1GenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { resolveTakedown } from '../../src/server/takedown-resolution'
import { applyTakedownResolutionEffects } from '../../src/server/takedown-resolution-effects'
import { setupTakedownResolutionEffectsFixture, expectedResolutionAudit, resolutionEmailView,
  resolutionSnapshot } from './takedown-resolution-effects-fixture'
import { assertResolutionRemoved } from './takedown-resolution-action-contract'

type Fixture = Awaited<ReturnType<typeof setupTakedownResolutionEffectsFixture>>
type Snapshot = Awaited<ReturnType<typeof resolutionSnapshot>>
const identity = { auditId: 'aud_combined', now: '2035-02-02T00:00:00.000Z' }
const detail = { generationId: 'source', note: '处理说明', generations: 2, uploads: 1, blocked: true }

/** 夹具仅提供真实种子/对象/完整通知；所有决议及审计均由新生产组合取得。 */
async function setup() {
  const f = await setupTakedownResolutionEffectsFixture('d1')
  if (!f.h.d1) { await f.h.close(); throw new Error('Expected actual D1 fixture') }
  const input = { database: f.h.d1, objects: f.bucket.objects, notifications: f.deps.notifications }
  return { ...f, input, combined: createD1TakedownResolutionDependencies(input) }
}

/** effects只允许独立审计与发件箱变化，完整三账和非目标物理集合保持。 */
async function unchanged(f: Fixture, before: Snapshot, physical: string[]) {
  const after = await resolutionSnapshot(f.h)
  for (const table of Object.keys(before).filter(t => !['admin_audit', 'email_outbox'].includes(t))) {
    expect(after[table]).toEqual(before[table])
  }
  expect([...f.bucket.present]).toEqual(physical)
}

afterEach(() => vi.restoreAllMocks())
describe('D1下架决议完整组合', () => {
  it('实际remove与完整原路退款/物理删除/审计邮件，再重放零重复效果', async () => {
    const f = await setup()
    try {
      const { resolution, effects } = f.combined
      expect(resolution.objects).toBe(f.input.objects)
      expect(effects.notifications).toBe(f.input.notifications)
      expect(resolution.refund.failure).toBe(resolution.refund.history)
      const result = await resolveTakedown(resolution, f.command)
      await assertResolutionRemoved(f, result)
      const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
      await applyTakedownResolutionEffects(effects, result, identity)
      expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity, detail)])
      expect((await f.emailRows()).map(resolutionEmailView)).toEqual([
        { key: 'content_removed:resolution:owner', template: 'content_removed', to: 'owner@example.com',
          userId: 'owner', locale: 'en', params: { reportId: 'resolution', videos: 2 }, status: 'sent', attempts: 1 },
        { key: 'takedown_resolved:resolution', template: 'takedown_resolved', to: 'reporter@example.com',
          userId: null, locale: 'en', params: { reportId: 'resolution', outcome: 'removed' }, status: 'sent', attempts: 1 },
      ])
      await unchanged(f, committed, physical)
      const beforeReplay = await resolutionSnapshot(f.h), deletes = [...f.bucket.deletes]
      const replay = await resolveTakedown(resolution, { ...f.command, adminId: 'later', note: '后来说明' })
      expect(replay.kind).toBe('existing')
      await applyTakedownResolutionEffects(effects, replay, { ...identity, auditId: 'aud_replay' })
      expect(await resolutionSnapshot(f.h)).toEqual(beforeReplay)
      expect(f.bucket.deletes).toEqual(deletes)
      expect(f.send).toHaveBeenCalledTimes(2)
    } finally { await f.h.close() }
  })

  it('reject无来源不碰对象或账务，真实finish后独立审计无移除统计', async () => {
    const f = await setup()
    try {
      await f.addReport('reject', null)
      const command = { ...f.command, reportId: 'reject', action: 'reject' as const }
      const result = await resolveTakedown(f.combined.resolution, command)
      expect(result).toMatchObject({ kind: 'completed', action: 'reject', operation: { source_id: null } })
      expect(f.bucket.gets).toEqual([])
      expect(f.bucket.deletes).toEqual([])
      const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
      await applyTakedownResolutionEffects(f.combined.effects, result, identity)
      expect(await f.auditRows()).toEqual([expectedResolutionAudit(identity,
        { generationId: null, note: '处理说明' }, { reportId: 'reject', outcome: 'rejected' })])
      expect((await f.emailRows()).map(resolutionEmailView)).toEqual([
        { key: 'takedown_resolved:reject', template: 'takedown_resolved', to: 'reporter@example.com',
          userId: null, locale: 'en', params: { reportId: 'reject', outcome: 'rejected' }, status: 'sent', attempts: 1 },
      ])
      await unchanged(f, committed, physical)
    } finally { await f.h.close() }
  })

  it('同一failure实例的真实历史证明支撑合法终态DELETE后恢复，无第二笔退款', async () => {
    const f = await setup()
    try {
      const deps = f.combined.resolution
      expect((await deps.claims.reserveReport(f.command)).kind).toBe('reserved')
      expect(await deps.refund.failure.fail({ generationId: 'source', code: 'content_removed',
        message: 'Removed', now: f.command.now })).toBe(true)
      const access = createD1GenerationAccessStore(f.input.database)
      expect(await access.deleteOwned({ generationId: 'source', userId: 'owner', now: f.command.now })).toBe(true)
      await expect(deps.refund.history.assertMissingRefund({ generationId: 'source', userId: 'owner' })).resolves.toBeUndefined()
      const result = await resolveTakedown(deps, f.command)
      expect(result).toMatchObject({ kind: 'completed', action: 'remove', generations: 1, uploads: 1,
        owners: [{ userId: 'owner', videos: 1 }] })
      const state = await resolutionSnapshot(f.h)
      expect(state.credit_ledger.filter(row => row.idempotency_key === 'generation_refund:source')).toHaveLength(1)
      expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
        .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: null })
      expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
    } finally { await f.h.close() }
  })

  for (const stage of ['get', 'delete'] as const) it(`${stage}未知原错及stack穿过完整组合，恢复只退款一次`, async () => {
    const f = await setup()
    try {
      const original = new Error(`controlled-${stage}`), stack = original.stack
      if (stage === 'get') f.bucket.failGet(original)
      else f.bucket.failDelete('uploads/frozen', original)
      const error: unknown = await resolveTakedown(f.combined.resolution, f.command).catch((error: unknown) => error)
      expect(error).toBe(original)
      expect(error instanceof Error ? error.stack : undefined).toBe(stack)
      expect(await f.combined.resolution.query.findByReport('resolution'))
        .toMatchObject({ status: stage === 'get' ? 'reserved' : 'prepared' })
      expect(await f.auditRows()).toEqual([])
      if (stage === 'get') f.bucket.recoverRead()
      else f.bucket.recoverDelete('uploads/frozen')
      expect((await resolveTakedown(f.combined.resolution, f.command)).kind).toBe('completed')
      const state = await resolutionSnapshot(f.h)
      expect(state.credit_ledger.filter(row => row.idempotency_key === 'generation_refund:source')).toHaveLength(1)
      expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
    } finally { await f.h.close() }
  })

  it('实际原生audit CHECK保留driver原对象/stack、完成业务及零通知，不假称回滚', async () => {
    const f = await setup()
    try {
      let original: unknown, stack: string | undefined
      const database = new Proxy(f.input.database, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'run') return async () => {
              try { return await s.run() } catch (error) {
                original = error; stack = error instanceof Error ? error.stack : undefined; throw error
              }
            }
            const value = Reflect.get(s, k)
            return typeof value === 'function' ? value.bind(s) : value
          } })
          return wrap(target.prepare(sql))
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
      // 代理只观察原生异常，所有SQL、绑定、批次及结果仍由同一真实D1执行。
      const combined = createD1TakedownResolutionDependencies({ ...f.input, database })
      const result = await resolveTakedown(combined.resolution, f.command)
      await f.installInsertFailure('admin_audit')
      const committed = await resolutionSnapshot(f.h), physical = [...f.bucket.present]
      const error: unknown = await applyTakedownResolutionEffects(combined.effects, result, identity).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect(error instanceof Error ? error.stack : undefined).toBe(stack)
      expect(stack).toBeTruthy()
      expect(error instanceof Error ? error.message : '').toContain('CHECK constraint failed: effects_admin_audit_check')
      expect(await resolutionSnapshot(f.h)).toEqual(committed)
      expect([...f.bucket.present]).toEqual(physical)
      expect(f.calls).toEqual({ audit: 0, query: 0, enqueue: 0 })
      expect(f.send).not.toHaveBeenCalled()
    } finally { await f.h.close() }
  })
})
