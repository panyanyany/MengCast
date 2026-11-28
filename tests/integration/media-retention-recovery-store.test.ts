import { describe, expect, it } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import { createD1MediaRetentionRecoveryStore } from '../../src/server/platform/database/d1-media-retention-recovery-store'
import { createPostgresMediaRetentionRecoveryStore } from '../../src/server/platform/database/postgres-media-retention-recovery-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const threshold = '2035-01-05T00:05:00.000Z', now = '2035-01-05T00:10:00.000Z'
const old = '2034-01-01T00:00:00.000Z', recent = '2035-01-01T00:00:00.000Z'
type Seed = Pick<MediaCleanupOperationRow, 'id'> & Partial<MediaCleanupOperationRow>
type Fixture = Awaited<ReturnType<typeof setup>>
const eligible = ['null-z', 'null-a', 'old-z', 'old-a', 'equal-a', 'equal-b']
const seeds: Seed[] = [
  { id: 'equal-b', last_attempt_at: threshold }, { id: 'null-a' },
  { id: 'old-a', last_attempt_at: old }, { id: 'null-z', created_at: old, kind: 'retention_upload' },
  { id: 'old-z', created_at: old, last_attempt_at: old, kind: 'retention_upload' },
  { id: 'equal-a', last_attempt_at: threshold, kind: 'retention_upload' },
  { id: 'after', last_attempt_at: '2035-01-05T00:05:00.001Z' },
  { id: 'reserved', status: 'reserved' }, { id: 'completed', status: 'completed' },
  { id: 'takedown', kind: 'takedown' }, { id: "坏'候选😀", status: 'reserved' },
]

/** 仅候选header种子，不伪造完整冻结目标；即使prepared也不授予删除权限。 */
function operation(seed: Seed): MediaCleanupOperationRow {
  return { kind: 'retention_output', status: 'prepared', created_at: recent,
    source_id: null, report_id: null, action: null, admin_id: null, resolution_note: null,
    source_upload_id: null, source_user_id: null, source_r2_key: null, source_sha256: null,
    source_upload_expired_at: null, sha256: null, prepared_at: recent, completed_at: null, last_attempt_at: null, ...seed }
}

/** 复用真实业务harness，不依赖下架业务fixture构造候选资格。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const operations = seeds.map(operation)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    for (const row of operations) {
      const columns = Object.keys(row)
      const markers = columns.map((_, i) => h.d1 ? '?' : `$${i + 1}`)
      await h.database.execute(`INSERT INTO media_cleanup_operations(${columns.join(',')}) VALUES (${markers.join(',')})`,
        Object.values(row))
    }
    const before = await recoveryStoreSnapshot(h)
    expect(Object.keys(before)).toHaveLength(17)
    expect(before.media_cleanup_targets).toEqual([])
    return { h, operations, before, snapshot: () => recoveryStoreSnapshot(h) }
  } catch (error) { await h.close(); throw error }
}

/** 平台原生工厂仅装配句柄，不替换SQL或查询结果。 */
function store(native: Pick<Fixture['h'], 'd1' | 'pool'>) {
  return native.d1 ? createD1MediaRetentionRecoveryStore(native.d1) : createPostgresMediaRetentionRecoveryStore(native.pool!)
}

/** 全十七表独立期望只改变指定header字段。 */
function attempted(f: Fixture, id: string, at: string, before = f.before) {
  return { ...before, media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === id
    ? { ...row, last_attempt_at: at } : row) }
}

/** 真实驱动先记录，外层必须传播同一异常对象与原stack。 */
function sameError(error: unknown, observed: ReturnType<typeof observeRecoveryDriver>) {
  expect(observed.errors).toHaveLength(1)
  expect(error).toBeInstanceOf(Error)
  expect(error).toBe(observed.errors[0]!.error)
  expect(error instanceof Error ? error.stack : undefined).toBe(observed.errors[0]!.stack)
  expect(observed.errors[0]!.stack).toBeTruthy()
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}保留期候选与尝试认领`, () => {
  /** 每例独立真实库且关闭连接，不借助旧列表作为认领授权。 */
  async function using(run: (f: Fixture) => Promise<void>) {
    const f = await setup(backend)
    try { await run(f) } finally { await f.h.close() }
  }

  it('两kind仅prepared，NULL优先再attempt/created/id，limit与等号边界且零写', async () => {
    await using(async f => {
      for (const limit of [0, 1, 2, 4, 6, 20]) {
        expect(await store(f.h).dueIds({ eligibleBefore: threshold, limit })).toEqual(eligible.slice(0, limit))
        expect(await f.snapshot()).toEqual(f.before)
      }
    })
  })

  it('拒绝missing/takedown/reserved/completed/晚1ms与注入id，全表零写', async () => {
    await using(async f => {
      for (const id of ['missing', 'takedown', 'reserved', 'completed', 'after', "' OR 1=1 --"]) {
        expect(await store(f.h).claimAttempt({ id, now, eligibleBefore: threshold })).toBeNull()
        expect(await f.snapshot()).toEqual(f.before)
      }
    })
  })

  for (const id of ['null-z', 'null-a', 'old-z', 'equal-a']) it(`${id}只推进attempt，冷却内重复拒绝而等阈值可再次认领`, async () => {
    await using(async f => {
      const expected = { ...f.operations.find(row => row.id === id)!, last_attempt_at: now }
      expect(await store(f.h).claimAttempt({ id, now, eligibleBefore: threshold })).toEqual(expected)
      expect(await f.snapshot()).toEqual(attempted(f, id, now))
      expect(await store(f.h).claimAttempt({ id, now, eligibleBefore: threshold })).toBeNull()
      expect(await store(f.h).dueIds({ eligibleBefore: threshold, limit: 20 })).toEqual(eligible.filter(value => value !== id))
      const later = '2035-01-05T00:15:00.000Z'
      expect(await store(f.h).claimAttempt({ id, now: later, eligibleBefore: now }))
        .toEqual({ ...expected, last_attempt_at: later })
      expect(await f.snapshot()).toEqual(attempted(f, id, later))
    })
  })

  for (const field of ['kind', 'status', 'last_attempt_at'] as const) it(`候选后${field}改变，claim单语句重核资格`, async () => {
    await using(async f => {
      expect(await store(f.h).dueIds({ eligibleBefore: threshold, limit: 1 })).toEqual(['null-z'])
      const value = field === 'kind' ? 'takedown' : field === 'status' ? 'completed' : now
      await f.h.database.execute(`UPDATE media_cleanup_operations SET ${field}=${f.h.d1 ? '?' : '$1'} WHERE id='null-z'`, [value])
      const expected = { ...f.before, media_cleanup_operations: f.before.media_cleanup_operations.map(row => row.id === 'null-z'
        ? { ...row, [field]: value } : row) }
      expect(await store(f.h).claimAttempt({ id: 'null-z', now, eligibleBefore: threshold })).toBeNull()
      expect(await f.snapshot()).toEqual(expected)
    })
  })

  it('未完成计划先推进attempt，重建工厂后limit轮转而非卡第一页', async () => {
    await using(async f => {
      let expected = f.before
      for (const page of [['null-z', 'null-a'], ['old-z', 'old-a'], ['equal-a', 'equal-b']]) {
        expect(await store(f.h).dueIds({ eligibleBefore: threshold, limit: 2 })).toEqual(page)
        for (const id of page) {
          expect(await store(f.h).claimAttempt({ id, now, eligibleBefore: threshold }))
            .toEqual({ ...f.operations.find(row => row.id === id)!, last_attempt_at: now })
          expected = attempted(f, id, now, expected)
        }
        expect(await f.snapshot()).toEqual(expected)
      }
      expect(await store(f.h).dueIds({ eligibleBefore: threshold, limit: 2 })).toEqual([])
    })
  })

  for (const method of ['dueIds', 'claimAttempt'] as const) it(`${method}真实缺表保原driver错误/stack，恢复后连接可用`, async () => {
    await using(async f => {
      const observed = observeRecoveryDriver(f.h), native = store(observed.native)
      await f.h.database.execute('ALTER TABLE media_cleanup_operations RENAME TO retention_recovery_unavailable')
      try {
        const result = method === 'dueIds' ? native.dueIds({ eligibleBefore: threshold, limit: 2 })
          : native.claimAttempt({ id: 'null-a', now, eligibleBefore: threshold })
        sameError(await result.catch((error: unknown) => error), observed)
      } finally {
        await f.h.database.execute('ALTER TABLE retention_recovery_unavailable RENAME TO media_cleanup_operations')
      }
      expect(await native.dueIds({ eligibleBefore: threshold, limit: 2 })).toEqual(['null-z', 'null-a'])
      expect(await f.snapshot()).toEqual(f.before)
    })
  })

  it('认领真实尾CHECK保原错误/stack且十七表整退，解除后仍可认领', async () => {
    await using(async f => {
      await f.h.database.execute('CREATE TABLE retention_attempt_guard(ok INTEGER CONSTRAINT retention_attempt_check CHECK(ok=1))')
      if (f.h.d1) await f.h.database.execute(`CREATE TRIGGER retention_attempt_guard AFTER UPDATE OF last_attempt_at
        ON media_cleanup_operations BEGIN INSERT INTO retention_attempt_guard VALUES(0); END`)
      else {
        await f.h.database.execute(`CREATE FUNCTION retention_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO retention_attempt_guard VALUES(0); RETURN NEW; END $$`)
        await f.h.database.execute(`CREATE TRIGGER retention_attempt_guard AFTER UPDATE OF last_attempt_at
          ON media_cleanup_operations FOR EACH ROW EXECUTE FUNCTION retention_attempt_guard()`)
      }
      const observed = observeRecoveryDriver(f.h), native = store(observed.native)
      const error = await native.claimAttempt({ id: 'null-a', now, eligibleBefore: threshold }).catch((error: unknown) => error)
      sameError(error, observed)
      expect(String(error)).toContain('retention_attempt_check')
      expect(await f.snapshot()).toEqual(f.before)
      await f.h.database.execute(`DROP TRIGGER retention_attempt_guard${f.h.d1 ? '' : ' ON media_cleanup_operations'}`)
      expect(await native.claimAttempt({ id: 'null-a', now, eligibleBefore: threshold }))
        .toEqual({ ...f.operations.find(row => row.id === 'null-a')!, last_attempt_at: now })
      expect(await f.snapshot()).toEqual(attempted(f, 'null-a', now))
    })
  })
})
