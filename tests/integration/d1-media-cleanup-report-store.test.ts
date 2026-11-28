import { describe, expect, it } from 'vitest'
import type { MediaCleanupReportClaimCommand, MediaCleanupReportStore } from '../../src/server/media-cleanup-store'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createBusinessHarness } from './business-harness'

const command: MediaCleanupReportClaimCommand = { reportId: "举报'甲", action: 'remove', generationId: null, adminId: "管理'员", note: "说明'😀\n第二行", now: '2026-10-27' }
/** 真实D1事务外壳与零余额业务来源，不创建财务变动或外部对象。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,expired_at,created_at) VALUES ('upload','owner','uploads/原图','image/png',8,'原hash','expired','2026')")
  await h.database.execute("UPDATE generations SET upload_id='upload' WHERE id='generation'")
  await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
    VALUES (?,'举报者','r@example.com','ref','generation','copyright','2027','2026')`, [command.reportId])
  return { ...h, store: createD1MediaCleanupReportStore(h.d1!), plans: () => h.database.query('SELECT * FROM media_cleanup_operations ORDER BY id') }
}
/** 认领之外的所有业务及目标快照必须不变，不能隐式完成举报或触发财务。 */
async function untouched(h: Awaited<ReturnType<typeof setup>>) {
  const result = []
  for (const table of ['users', 'orders', 'uploads', 'generations', 'takedown_requests', 'credit_ledger', 'credit_grants', 'admin_audit', 'email_outbox', 'media_cleanup_targets', 'media_gc_state']) {
    result.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1`))
  }
  return result
}
/** 观测真实批次错误身份；尾部实际SQL约束失败仍由数据库回滚。 */
async function failure(h: Awaited<ReturnType<typeof setup>>, action: (store: MediaCleanupReportStore) => Promise<unknown>) {
  let original: unknown, stack: string | undefined
  const db = new Proxy(h.d1!, { get(target, key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
      try { return await target.batch(statements) } catch (error) {
        original = error
        stack = error instanceof Error ? error.stack : undefined
        throw error
      }
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const before = { plans: await h.plans(), other: await untouched(h) }
  const error: unknown = await action(createD1MediaCleanupReportStore(db)).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).toBe(original)
  expect((error as Error).stack).toBe(stack)
  expect(stack).toBeTruthy()
  expect({ plans: await h.plans(), other: await untouched(h) }).toEqual(before)
  expect(await h.database.first('SELECT 1 AS usable')).toEqual({ usable: 1 })
}

describe('D1举报持久认领', () => {
  it('首次remove完整冻结来源/参数/NULL并只写reserved计划', async () => {
    const h = await setup()
    try {
      const before = await untouched(h)
      const expected = { id: `report:${command.reportId}`, kind: 'takedown', status: 'reserved', created_at: command.now,
        report_id: command.reportId, source_id: 'generation', action: 'remove', admin_id: command.adminId, resolution_note: command.note,
        source_upload_id: 'upload', source_user_id: 'owner', source_r2_key: 'uploads/原图', source_sha256: '原hash', source_upload_expired_at: 'expired',
        sha256: '原hash', prepared_at: null, completed_at: null, last_attempt_at: null }
      expect(await h.store.reserveReport(command)).toEqual({ kind: 'reserved', operation: expected })
      expect(await h.plans()).toEqual([expected])
      expect(await untouched(h)).toEqual(before)
    } finally { await h.close() }
  })
  it('reject忽略目标覆盖，未关联生成合法且NULL原样保存', async () => {
    const h = await setup()
    try {
      await h.database.execute('UPDATE takedown_requests SET generation_id=NULL')
      const before = await untouched(h)
      const result = await h.store.reserveReport({ ...command, action: 'reject', generationId: 'other-generation', note: null })
      expect(result).toMatchObject({ kind: 'reserved', operation: { source_id: null, action: 'reject', resolution_note: null,
        source_upload_id: null, source_user_id: null, source_r2_key: null, source_sha256: null, source_upload_expired_at: null, sha256: null } })
      expect(await h.plans()).toHaveLength(1)
      expect(await untouched(h)).toEqual(before)
    } finally { await h.close() }
  })
  it('显式remove目标可覆盖关联；缺失upload不新增拒绝且保g.upload_id', async () => {
    const h = await setup()
    try {
      await h.database.execute("DELETE FROM uploads WHERE id='upload'")
      // 旧schema允许保留缺失上传编号，模拟真实既有来源快照。
      await h.database.execute("UPDATE generations SET upload_id='gone' WHERE id='other-generation'")
      expect(await h.store.reserveReport({ ...command, generationId: 'other-generation' })).toMatchObject({ kind: 'reserved', operation: {
        source_id: 'other-generation', source_upload_id: 'gone', source_user_id: 'other', source_r2_key: null, source_sha256: null, source_upload_expired_at: null,
      } })
    } finally { await h.close() }
  })
  it('首次缺举报/非open/remove无目标准确分类并零写', async () => {
    const h = await setup()
    try {
      expect(await h.store.reserveReport({ ...command, reportId: 'missing' })).toEqual({ kind: 'not_found' })
      expect(await h.store.reserveReport({ ...command, reportId: "' OR 1=1 --" })).toEqual({ kind: 'not_found' })
      for (const status of ['removed', 'rejected']) {
        await h.database.execute(`UPDATE takedown_requests SET status='${status}'`)
        expect(await h.store.reserveReport(command)).toEqual({ kind: 'already_resolved' })
      }
      await h.database.execute("UPDATE takedown_requests SET status='open',generation_id=NULL")
      const before = await untouched(h)
      expect(await h.store.reserveReport(command)).toEqual({ kind: 'generation_not_found' })
      expect(await h.store.reserveReport({ ...command, generationId: "missing' OR 1=1--" })).toEqual({ kind: 'generation_not_found' })
      expect(await h.plans()).toEqual([])
      expect(await untouched(h)).toEqual(before)
    } finally { await h.close() }
  })
  it('同动作重试保原参数；改关联/完成/来源删除后仍existing，异动作或显式异目标冲突', async () => {
    const h = await setup()
    try {
      const first = await h.store.reserveReport(command)
      expect(first.kind).toBe('reserved')
      const frozen = (await h.plans())[0]
      await h.database.execute("UPDATE takedown_requests SET generation_id='other-generation',status='removed'")
      expect(await h.store.reserveReport({ ...command, adminId: '后来管理员', note: '新说明', now: 'later' })).toEqual({ kind: 'existing', operation: frozen })
      expect(await h.store.reserveReport({ ...command, action: 'reject' })).toEqual({ kind: 'conflict' })
      expect(await h.store.reserveReport({ ...command, generationId: 'other-generation' })).toEqual({ kind: 'conflict' })
      expect(await h.store.reserveReport({ ...command, generationId: 'generation' })).toEqual({ kind: 'existing', operation: frozen })
      await h.database.execute("UPDATE media_cleanup_operations SET status='completed',completed_at='done'")
      await h.database.execute('DELETE FROM orders')
      await h.database.execute('DELETE FROM takedown_requests')
      await h.database.execute('DELETE FROM users')
      expect(await h.store.reserveReport(command)).toEqual({ kind: 'existing', operation: { ...(frozen as object), status: 'completed', completed_at: 'done' } })
      expect(await h.plans()).toHaveLength(1)
    } finally { await h.close() }
  })
  for (const rival of [{ action: 'remove' as const, generationId: null }, { action: 'reject' as const, generationId: null }, { action: 'remove' as const, generationId: 'other-generation' }]) {
    it(`同报告并发竞争保唯一冻结计划：${rival.action}/${rival.generationId}`, async () => {
      const h = await setup()
      try {
        const results = await Promise.all([h.store.reserveReport(command), h.store.reserveReport({ ...command, ...rival, adminId: 'rival' })])
        expect(results[0].kind).toBe('reserved')
        expect(results[1].kind).toBe(rival.action === 'remove' && rival.generationId === null ? 'existing' : 'conflict')
        expect(await h.plans()).toHaveLength(1)
        expect((await h.plans())[0]).toMatchObject({ admin_id: command.adminId, source_id: 'generation', action: 'remove' })
      } finally { await h.close() }
    })
  }
  it('批外来源变化由同batch最新资格/快照决定，而非预读授权', async () => {
    const h = await setup()
    try {
      const db = new Proxy(h.d1!, { get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          await h.database.execute("UPDATE takedown_requests SET generation_id='other-generation'")
          return target.batch(statements)
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
      expect(await createD1MediaCleanupReportStore(db).reserveReport(command)).toMatchObject({ kind: 'reserved', operation: { source_id: 'other-generation', source_user_id: 'other', source_upload_id: 'upload' } })
    } finally { await h.close() }
  })
  for (const kind of ['check', 'unique'] as const) {
    it(`尾部真实${kind}失败保原对象stack且全批回滚`, async () => {
      const h = await setup()
      try {
        await h.database.execute('CREATE TABLE claim_tail(ok INTEGER CONSTRAINT claim_tail_check CHECK(ok=1), marker TEXT UNIQUE)')
        if (kind === 'unique') await h.database.execute("INSERT INTO claim_tail VALUES (1,'duplicate')")
        await h.database.execute(`CREATE TRIGGER claim_tail AFTER INSERT ON media_cleanup_operations BEGIN INSERT INTO claim_tail VALUES (${kind === 'check' ? 0 : 1},'duplicate'); END`)
        await failure(h, store => store.reserveReport(command))
        expect(await h.database.query('SELECT * FROM claim_tail')).toEqual(kind === 'check' ? [] : [{ ok: 1, marker: 'duplicate' }])
      } finally { await h.close() }
    })
  }
  it('非report唯一/主键冲突不能吞为existing，原错误与整批零写', async () => {
    const h = await setup()
    try {
      await h.database.execute('INSERT INTO media_cleanup_operations(id,kind,created_at) VALUES (?,\'retention_output\',\'2026\')', [`report:${command.reportId}`])
      await failure(h, store => store.reserveReport(command))
      await h.database.execute('DELETE FROM media_cleanup_operations')
      await h.database.execute("CREATE UNIQUE INDEX claim_admin_unique ON media_cleanup_operations(admin_id)")
      await h.database.execute("INSERT INTO media_cleanup_operations(id,kind,created_at,admin_id) VALUES ('different','retention_output','2026',?)", [command.adminId])
      await failure(h, store => store.reserveReport(command))
    } finally { await h.close() }
  })
})
