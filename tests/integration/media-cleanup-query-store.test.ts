import { describe, expect, it } from 'vitest'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { createD1MediaCleanupQueryStore, createPostgresMediaCleanupQueryStore } from '../../src/server/platform/database/media-cleanup-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const operation: MediaCleanupOperationRow = {
  id: "计划'一", kind: 'takedown', status: 'prepared', created_at: '2026-10-27T00:00:00.000Z',
  source_id: 'generation', report_id: "举报'一", action: 'remove', admin_id: "管理员'甲", resolution_note: "原说明\n含'引号与😀",
  source_upload_id: 'upload', source_user_id: 'owner', source_r2_key: "uploads/owner/图'像", source_sha256: '原hash',
  source_upload_expired_at: 'expired', sha256: '捕获hash', prepared_at: 'prepared', completed_at: null, last_attempt_at: 'attempt',
}
const unresolved: MediaCleanupOperationRow = {
  id: 'unresolved', kind: 'takedown', status: 'reserved', created_at: '2026', source_id: null, report_id: null,
  action: 'reject', admin_id: null, resolution_note: null, source_upload_id: null, source_user_id: null, source_r2_key: null,
  source_sha256: null, source_upload_expired_at: null, sha256: null, prepared_at: null, completed_at: null, last_attempt_at: null,
}
const target: MediaCleanupTargetRow = {
  operation_id: operation.id, kind: 'generation', target_id: "任务'甲", user_id: 'owner',
  r2_key: "outputs/owner/视'频", poster_key: 'outputs/owner/封面😀', refund_required: 1, notify_owner: 1, captured_live: null,
}

/** 绑定完整来源和目标字段，保留未定位举报及跨计划同目标的合法快照。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1MediaCleanupQueryStore(h.d1) : createPostgresMediaCleanupQueryStore(h.pool!)
  const markers = (count: number) => Array.from({ length: count }, (_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('upload','owner','uploads/owner/image','image/png',8,'2026')")
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,reporter_user_id,content_ref,generation_id,reason,due_at,created_at)
      VALUES (${markers(9)})`, [operation.report_id, '举报者', 'reporter@example.com', 'owner', 'ref', 'generation', 'copyright', '2027', '2026'])
    for (const row of [operation, unresolved]) {
      await h.database.execute(`INSERT INTO media_cleanup_operations(${Object.keys(row).join(',')}) VALUES (${markers(Object.keys(row).length)})`, Object.values(row))
    }
    // 故意逆序插入，且其它计划拥有同target_id，验证排序和operation_id隔离。
    for (const row of [
      { ...target, kind: 'upload', refund_required: 0, notify_owner: 0, poster_key: null, captured_live: 0 },
      target,
      { ...target, target_id: 'a', r2_key: null, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 },
      { ...target, operation_id: unresolved.id, r2_key: '其它计划' },
    ]) {
      await h.database.execute(`INSERT INTO media_cleanup_targets(${Object.keys(row).join(',')}) VALUES (${markers(Object.keys(row).length)})`, Object.values(row))
    }
    return { ...h, store }
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 比较业务来源及三张清理表全行，普通查询不能修改持久状态。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const rows = []
  for (const table of ['users', 'uploads', 'generations', 'takedown_requests', 'media_cleanup_operations', 'media_cleanup_targets', 'media_gc_state']) {
    rows.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1,2,3`))
  }
  return rows
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}持久清理普通查询`, () => {
  it('按操作及report完整保留NULL/Unicode/引号，状态和kind不隐式过滤且只读', async () => {
    const h = await setup(backend)
    try {
      const before = await snapshot(h)
      expect(await h.store.findOperation(operation.id)).toEqual(operation)
      expect(await h.store.findByReport(operation.report_id!)).toEqual(operation)
      expect(await h.store.findOperation(unresolved.id)).toEqual(unresolved)
      expect(await snapshot(h)).toEqual(before)
      for (const [kind, status] of [['retention_upload', 'completed'], ['retention_output', 'reserved']] as const) {
        await h.database.execute(`UPDATE media_cleanup_operations SET kind='${kind}',status='${status}' WHERE id='unresolved'`)
        expect(await h.store.findOperation(unresolved.id)).toEqual({ ...unresolved, kind, status })
      }
      expect(await h.store.findOperation('missing')).toBeNull()
      expect(await h.store.findByReport('missing')).toBeNull()
      expect(await h.store.findOperation("' OR 1=1 --")).toBeNull()
      expect(await h.store.findByReport("' OR 1=1 --")).toBeNull()
    } finally { await h.close() }
  })
  it('目标按kind和target_id稳定排序，完整保留0/1/NULL且跨计划不混入', async () => {
    const h = await setup(backend)
    try {
      const before = await snapshot(h)
      expect(await h.store.listTargets(operation.id)).toEqual([
        { ...target, target_id: 'a', r2_key: null, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 },
        target,
        { ...target, kind: 'upload', refund_required: 0, notify_owner: 0, poster_key: null, captured_live: 0 },
      ])
      expect(await h.store.listTargets(unresolved.id)).toEqual([{ ...target, operation_id: unresolved.id, r2_key: '其它计划' }])
      expect(await h.store.listTargets('missing')).toEqual([])
      expect(await h.store.listTargets("' OR 1=1 --")).toEqual([])
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  it('真实业务来源删除后仍能按原报告和来源快照定位，不重新JOIN来源', async () => {
    const h = await setup(backend)
    try {
      const targets = await h.database.query('SELECT * FROM media_cleanup_targets ORDER BY kind,target_id,operation_id')
      await h.database.execute('DELETE FROM orders')
      await h.database.execute('DELETE FROM takedown_requests')
      await h.database.execute("DELETE FROM users WHERE id='owner'")
      expect(await h.database.query('SELECT * FROM generations')).toEqual([])
      expect(await h.database.query('SELECT * FROM uploads')).toEqual([])
      const before = await snapshot(h)
      expect(await h.store.findOperation(operation.id)).toEqual(operation)
      expect(await h.store.findByReport(operation.report_id!)).toEqual(operation)
      expect(await h.store.listTargets(operation.id)).toHaveLength(3)
      expect(await h.database.query('SELECT * FROM media_cleanup_targets ORDER BY kind,target_id,operation_id')).toEqual(targets)
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  for (const [method, table] of [['findOperation', 'media_cleanup_operations'], ['findByReport', 'media_cleanup_operations'], ['listTargets', 'media_cleanup_targets']] as const) {
    it(`${method}真实driver错误保留原对象和stack，不降级不存在`, async () => {
      const h = await setup(backend)
      try {
        await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_${table}`)
        let original: unknown, stack: string | undefined
        const capture = (error: unknown) => {
          original = error
          stack = error instanceof Error ? error.stack : undefined
        }
        // 仅观测真实驱动抛出的对象，所有SQL仍在独立真实数据库执行。
        const d1 = h.d1 && new Proxy(h.d1, { get(database, key) {
          if (key === 'prepare') return (sql: string) => {
            const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
              if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
              if (k === 'first' || k === 'all') return async () => {
                try { return await s[k]() } catch (error) { capture(error); throw error }
              }
              const value = Reflect.get(s, k)
              return typeof value === 'function' ? value.bind(s) : value
            } })
            try { return wrap(database.prepare(sql)) } catch (error) { capture(error); throw error }
          }
          const value = Reflect.get(database, key)
          return typeof value === 'function' ? value.bind(database) : value
        } })
        const pg = h.pool && { async query(sql: string, values?: unknown[]) {
          try { return await h.pool!.query(sql, values) } catch (error) { capture(error); throw error }
        } }
        const store = d1 ? createD1MediaCleanupQueryStore(d1) : createPostgresMediaCleanupQueryStore(pg!)
        const error = await store[method](operation.id).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original)
        expect((error as Error).stack).toBe(stack)
        expect(stack).toBeTruthy()
        expect(await h.database.first('SELECT 1 AS usable')).toEqual({ usable: 1 })
      } finally { await h.close() }
    })
  }
})
