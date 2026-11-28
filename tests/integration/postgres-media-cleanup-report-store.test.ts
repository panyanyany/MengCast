import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import type { MediaCleanupReportClaimCommand, MediaCleanupReportStore } from '../../src/server/media-cleanup-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { mediaCleanupOperationLockKey } from '../../src/server/platform/database/media-cleanup-operation-locks'
import { createBusinessHarness } from './business-harness'

const command: MediaCleanupReportClaimCommand = { reportId: "举报'甲", action: 'remove', generationId: null, adminId: "管理'员", note: "说明'😀\n第二行", now: '2026-10-27' }
/** 真实PG专用连接与零余额业务来源，不创建财务变动或外部对象。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
  await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,expired_at,created_at) VALUES ('upload','owner','uploads/原图','image/png',8,'原hash','expired','2026')")
  await h.database.execute("UPDATE generations SET upload_id='upload' WHERE id='generation'")
  await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
    VALUES ($1,'举报者','r@example.com','ref','generation','copyright','2027','2026')`, [command.reportId])
  return { ...h, store: createPostgresMediaCleanupReportStore(h.pool!), plans: () => h.database.query('SELECT * FROM media_cleanup_operations ORDER BY id') }
}
/** 认领之外的所有业务及目标快照必须不变，不能隐式完成举报或触发财务。 */
async function untouched(h: Awaited<ReturnType<typeof setup>>) {
  const result = []
  for (const table of ['users', 'orders', 'uploads', 'generations', 'takedown_requests', 'credit_ledger', 'credit_grants', 'admin_audit', 'email_outbox', 'media_cleanup_targets', 'media_gc_state']) {
    result.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1`))
  }
  return result
}
/** 仅观测真实驱动错误与连接释放；不替代SQL、事务或约束。 */
function observed(h: Awaited<ReturnType<typeof setup>>) {
  let original: unknown, stack: string | undefined, releases = 0
  const store = createPostgresMediaCleanupReportStore({ async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, key) {
      if (key === 'query') return async (sql: string, values?: unknown[]) => {
        try { return await target.query(sql, values) } catch (error) {
          original = error
          stack = error instanceof Error ? error.stack : undefined
          throw error
        }
      }
      if (key === 'release') return (discard?: boolean) => { releases++; target.release(discard) }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } })
  return { store, error: () => ({ original, stack }), releases: () => releases }
}
/** 失败保原始错误/堆栈、全事务零写，释放连接后仍可查询。 */
async function failure(h: Awaited<ReturnType<typeof setup>>, action: (store: MediaCleanupReportStore) => Promise<unknown>) {
  const o = observed(h), before = { plans: await h.plans(), other: await untouched(h) }
  const error: unknown = await action(o.store).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).toBe(o.error().original)
  expect((error as Error).stack).toBe(o.error().stack)
  expect((error as Error).stack).toBeTruthy()
  expect(o.releases()).toBe(1)
  expect({ plans: await h.plans(), other: await untouched(h) }).toEqual(before)
  expect(await h.database.first('SELECT 1 AS usable')).toEqual({ usable: 1 })
}
/** 指定真实连接等待指定持有者，不以未结束Promise冒充锁证据。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, waiter: number, holder: number) {
  for (let i = 0; i < 100; i++) {
    if ((await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter])).rows[0].blocked) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Expected real PostgreSQL lock wait')
}
/** 测试独占连接由finally释放，事务自身的release不归还测试持有的连接。 */
function dedicated(client: PoolClient, beforeCommit: () => Promise<void> = async () => {}) {
  return { connect: async () => new Proxy(client, { get(target, key) {
    if (key === 'release') return () => {}
    if (key === 'query') return async (sql: string, values?: unknown[]) => {
      if (sql === 'COMMIT') await beforeCommit()
      return target.query(sql, values)
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } }) }
}

describe('PostgreSQL举报持久认领', () => {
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
  for (const winner of ['same', 'reject', 'target'] as const) {
    it(`操作锁真实等待，${winner}先行保赢家参数与唯一计划`, async () => {
      const h = await setup(), first = await h.pool!.connect(), second = await h.pool!.connect()
      let releaseGate: () => void = () => {}, reached: () => void = () => {}
      let task: Promise<unknown> | undefined, rival: Promise<unknown> | undefined
      const gate = new Promise<void>(resolve => { releaseGate = resolve }), ready = new Promise<void>(resolve => { reached = resolve })
      try {
        const a = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        const b = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        const c = { ...command, adminId: 'winner', ...(winner === 'reject' ? { action: 'reject' as const } : {}), ...(winner === 'target' ? { generationId: 'other-generation' } : {}) }
        task = createPostgresMediaCleanupReportStore(dedicated(first, async () => { reached(); await gate })).reserveReport(c)
        await Promise.race([ready, task.then(() => { throw new Error('Claim did not reach commit') })])
        rival = createPostgresMediaCleanupReportStore(dedicated(second)).reserveReport({ ...command, generationId: winner === 'target' ? 'generation' : null })
        await waitBlocked(h, b, a)
        releaseGate()
        expect(await task).toMatchObject({ kind: 'reserved', operation: { admin_id: 'winner', action: c.action, source_id: c.generationId ?? 'generation' } })
        expect(await rival).toMatchObject({ kind: winner === 'same' ? 'existing' : 'conflict' })
        expect(await h.plans()).toHaveLength(1)
        expect((await h.plans())[0]).toMatchObject({ admin_id: 'winner', action: c.action })
        expect(mediaCleanupOperationLockKey(`report:${command.reportId}`)).toBe(`media-cleanup:report:${command.reportId}`)
      } finally {
        // 先放行持锁事务，再等待竞争者，避免失败收尾卡在本测试的锁上。
        releaseGate()
        await task?.catch(() => {})
        await rival?.catch(() => {})
        first.release(); second.release(); await h.close()
      }
    })
  }
  for (const change of ['resolved', 'target'] as const) {
    it(`报告行真实锁等待后发现最新${change}资格，不使用旧来源`, async () => {
      const h = await setup(), holder = await h.pool!.connect(), worker = await h.pool!.connect()
      let task: Promise<unknown> | undefined
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT id FROM takedown_requests WHERE id=$1 FOR UPDATE', [command.reportId])
        const a = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        const b = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        task = createPostgresMediaCleanupReportStore(dedicated(worker)).reserveReport(command)
        await waitBlocked(h, b, a)
        await holder.query(change === 'resolved' ? "UPDATE takedown_requests SET status='rejected'" : "UPDATE takedown_requests SET generation_id='other-generation'")
        await holder.query('COMMIT')
        expect(await task).toMatchObject(change === 'resolved' ? { kind: 'already_resolved' } : { kind: 'reserved', operation: { source_id: 'other-generation', source_user_id: 'other' } })
        expect(await h.plans()).toHaveLength(change === 'resolved' ? 0 : 1)
      } finally {
        await holder.query('ROLLBACK')
        await task?.catch(() => {})
        holder.release(); worker.release(); await h.close()
      }
    })
  }
  for (const kind of ['check', 'unique'] as const) {
    it(`尾部真实${kind}失败保原对象stack且全批回滚`, async () => {
      const h = await setup()
      try {
        await h.database.execute('CREATE TABLE claim_tail(ok INTEGER CONSTRAINT claim_tail_check CHECK(ok=1), marker TEXT UNIQUE)')
        if (kind === 'unique') await h.database.execute("INSERT INTO claim_tail VALUES (1,'duplicate')")
        await h.database.execute(`CREATE FUNCTION reject_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO claim_tail VALUES (${kind === 'check' ? 0 : 1},'duplicate'); RETURN NEW; END $$`)
        await h.database.execute('CREATE TRIGGER claim_tail AFTER INSERT ON media_cleanup_operations FOR EACH ROW EXECUTE FUNCTION reject_claim()')
        await failure(h, store => store.reserveReport(command))
        expect(await h.database.query('SELECT * FROM claim_tail')).toEqual(kind === 'check' ? [] : [{ ok: 1, marker: 'duplicate' }])
      } finally { await h.close() }
    })
  }
  it('非report唯一/主键冲突不能吞为existing，原错误与整批零写', async () => {
    const h = await setup()
    try {
      await h.database.execute('INSERT INTO media_cleanup_operations(id,kind,created_at) VALUES ($1,\'retention_output\',\'2026\')', [`report:${command.reportId}`])
      await failure(h, store => store.reserveReport(command))
      await h.database.execute('DELETE FROM media_cleanup_operations')
      await h.database.execute("CREATE UNIQUE INDEX claim_admin_unique ON media_cleanup_operations(admin_id)")
      await h.database.execute("INSERT INTO media_cleanup_operations(id,kind,created_at,admin_id) VALUES ('different','retention_output','2026',$1)", [command.adminId])
      await failure(h, store => store.reserveReport(command))
    } finally { await h.close() }
  })
})
