import { describe, expect, it } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import type { BusinessBackend } from './business-harness'
import { cloneInheritanceDonor, inheritedTargets, inheritanceCommand, inheritanceSnapshot,
  reserveInheritance, setupInheritance, type InheritanceFactory, type InheritanceHarness } from './media-cleanup-inheritance-fixture'

/** 成功只新增B目标和推进B；借来的媒体、A计划、财务及所有副作用表均保持全行。 */
async function assertInherited(h: Awaited<ReturnType<typeof setupInheritance>>, factory: InheritanceFactory) {
  const before = await inheritanceSnapshot(h)
  const operation = { ...h.nextOperation, status: 'prepared', prepared_at: inheritanceCommand.now }
  expect(await factory(h).captureReport(inheritanceCommand)).toEqual({ kind: 'prepared', operation, targets: inheritedTargets() })
  expect(await inheritanceSnapshot(h)).toEqual({ ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === operation.id ? operation : row),
    media_cleanup_targets: [...before.media_cleanup_targets, ...inheritedTargets()].sort((a, b) =>
      String(a.operation_id).localeCompare(String(b.operation_id)) || String(a.kind).localeCompare(String(b.kind)) || String(a.target_id).localeCompare(String(b.target_id))),
  })
}

/** 不一致拒绝必须零写；这里只调用真实工厂，不提供假成功或SQL字符串断言。 */
async function assertRejected(h: InheritanceHarness, factory: InheritanceFactory) {
  const before = await inheritanceSnapshot(h)
  await expect(factory(h).captureReport(inheritanceCommand)).rejects.toThrow()
  expect(await inheritanceSnapshot(h)).toEqual(before)
}

/** 后继真实D1/PG注册后才执行继承合同；本支撑叶不代表现adapter已实现继承。 */
export function registerMediaCleanupInheritanceContract(backend: BusinessBackend, factory: InheritanceFactory) {
  describe(`${backend}跨举报目标继承合同`, () => {
    it('复制完整物理目标，保原退款proof/作者责任，借来行时间及财务全行不改', async () => {
      const h = await setupInheritance(backend)
      try { await assertInherited(h, factory) } finally { await h.close() }
    })
    for (const relation of ['hash', 'upload', 'generation', 'target'] as const) it(`仅持久${relation}关联足以恢复，来源删除不丢目标`, async () => {
      const h = await setupInheritance(backend)
      try {
        // 单关联边界构造历史持久快照，不冒称真实writer会重写已冻结来源。
        const changes: Partial<MediaCleanupOperationRow> = { source_id: null, source_upload_id: null, sha256: null, source_sha256: null }
        if (relation === 'hash') changes.sha256 = 'hash'
        if (relation === 'upload') changes.source_upload_id = 'upload'
        if (relation === 'generation') changes.source_id = 'source'
        await cloneInheritanceDonor(h, 'donor', changes)
        await h.database.execute("UPDATE media_cleanup_operations SET status='completed' WHERE id='report:report'")
        // target关联单独保留source目标，其余关联场景排除目标命中，避免测试被其它关联替代。
        if (relation !== 'target') await h.database.execute("UPDATE media_cleanup_targets SET target_id='old-' || target_id WHERE operation_id='donor'")
        await h.database.execute("DELETE FROM generations WHERE user_id='owner'")
        await h.database.execute("DELETE FROM uploads WHERE user_id='owner'")
        const result = await factory(h).captureReport(inheritanceCommand)
        const expected = inheritedTargets().map(row => ({ ...row, target_id: relation === 'target' ? row.target_id : `old-${row.target_id}` }))
        expect(result.targets).toEqual(expected.sort((a, b) => a.kind.localeCompare(b.kind) || a.target_id.localeCompare(b.target_id)))
        expect(await h.database.query("SELECT * FROM media_cleanup_targets WHERE operation_id='donor' ORDER BY kind,target_id")).toHaveLength(3)
      } finally { await h.close() }
    })
    for (const excluded of ['completed', 'reject', 'retention', 'unrelated', 'nullHash']) it(`${excluded}donor不能扩权`, async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute("UPDATE media_cleanup_operations SET status='completed' WHERE id='report:report'")
        const changes: Partial<MediaCleanupOperationRow> = excluded === 'completed' ? { status: 'completed' }
          : excluded === 'reject' ? { action: 'reject' }
          : excluded === 'retention' ? { kind: 'retention_upload' }
          : { sha256: excluded === 'nullHash' ? null : 'unrelated', source_id: null, source_upload_id: null }
        await cloneInheritanceDonor(h, 'excluded', changes)
        if (excluded === 'unrelated' || excluded === 'nullHash') {
          await h.database.execute("UPDATE media_cleanup_targets SET target_id='unrelated-' || target_id WHERE operation_id='excluded'")
          // 历史NULL边界同时匹配当前来源；不是合法writer将已知hash回退为NULL的流程。
          if (excluded === 'nullHash') {
            await h.database.execute("UPDATE media_cleanup_operations SET sha256=NULL,source_sha256=NULL WHERE id='report:b'")
            await h.database.execute("UPDATE uploads SET sha256=NULL WHERE id='upload'")
          }
        }
        const before = await inheritanceSnapshot(h)
        const result = await factory(h).captureReport({ ...inheritanceCommand, sha256: excluded === 'nullHash' ? null : 'hash' })
        expect(result.targets).toEqual([])
        const after = await inheritanceSnapshot(h)
        expect(after.media_cleanup_targets).toEqual(before.media_cleanup_targets)
        expect(after.generations).toEqual(before.generations)
        expect(after.uploads).toEqual(before.uploads)
      } finally { await h.close() }
    })
    it('空串hash是已知值；历史NULL分类复制为0，原A保持NULL', async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute("UPDATE uploads SET sha256='' WHERE id='upload'")
        await h.database.execute("UPDATE media_cleanup_operations SET sha256='',source_sha256='',source_id=NULL,source_upload_id=NULL")
        await h.database.execute('UPDATE media_cleanup_targets SET captured_live=NULL')
        const result = await factory(h).captureReport({ ...inheritanceCommand, sha256: '' })
        expect(result.targets).toEqual(inheritedTargets())
        expect(await h.database.query("SELECT captured_live FROM media_cleanup_targets WHERE operation_id='report:report'")).toEqual([{ captured_live: null }, { captured_live: null }, { captured_live: null }])
      } finally { await h.close() }
    })
    it('同payload多个donor去重，不改原作者责任', async () => {
      const h = await setupInheritance(backend)
      try {
        await cloneInheritanceDonor(h, 'duplicate')
        await assertInherited(h, factory)
      } finally { await h.close() }
    })
    for (const field of ['user_id', 'r2_key', 'poster_key', 'refund_required']) it(`donor同ID的${field}冲突必须整退`, async () => {
      const h = await setupInheritance(backend)
      try {
        await cloneInheritanceDonor(h, 'conflict')
        const value = field === 'refund_required' ? '1' : "'conflicting'"
        await h.database.execute(`UPDATE media_cleanup_targets SET ${field}=${value} WHERE operation_id='conflict' AND target_id='finished'`)
        await assertRejected(h, factory)
      } finally { await h.close() }
    })
    for (const sql of [
      "UPDATE uploads SET expired_at=NULL WHERE id='upload'",
      "UPDATE uploads SET user_id='other' WHERE id='upload'",
      "UPDATE uploads SET r2_key='new-key' WHERE id='upload'",
      "UPDATE generations SET removed_at=NULL WHERE id='finished'",
      "UPDATE generations SET user_id='other' WHERE id='finished'",
      "UPDATE generations SET output_r2_key='new-key' WHERE id='finished'",
      "UPDATE generations SET share_poster_key='new-key' WHERE id='finished'",
    ]) it(`借来当前行资格冲突整退：${sql}`, async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute(sql)
        await assertRejected(h, factory)
      } finally { await h.close() }
    })
    it('借来gen已清NULL键仍合法；缺失行不按当前源猜分类', async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute("UPDATE generations SET output_r2_key=NULL,share_poster_key=NULL WHERE id='finished'")
        await assertInherited(h, factory)
      } finally { await h.close() }
    })
    it('新failed/poster-only仍计live但不通知，借来目标不重写旧时间', async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
          upload_id,provider,status,share_poster_key,created_at,updated_at)
          VALUES ('new','owner','style','short',5,0,'upload','mock','failed','new-poster','2035','2035')`)
        const before = await inheritanceSnapshot(h)
        const result = await factory(h).captureReport(inheritanceCommand)
        const target = { operation_id: 'report:b', kind: 'generation', target_id: 'new', user_id: 'owner',
          r2_key: null, poster_key: 'new-poster', refund_required: 0, notify_owner: 0, captured_live: 1 }
        expect(result.targets).toEqual([...inheritedTargets().slice(0, 1), target, ...inheritedTargets().slice(1)])
        expect(result.targets.filter(row => row.captured_live === 1)).toEqual([target])
        expect(result.targets.filter(row => row.notify_owner === 1)).toEqual([])
        const after = await inheritanceSnapshot(h)
        expect(after.generations).toEqual(before.generations.map(row => row.id === 'new'
          ? { ...row, removed_at: inheritanceCommand.now, updated_at: inheritanceCommand.now } : row))
        for (const table of ['uploads', 'users', 'credit_ledger', 'credit_grants', 'credit_allocations']) expect(after[table]).toEqual(before[table])
      } finally { await h.close() }
    })
    it('prepared/completed重放不追加后来donor，也不重分类', async () => {
      const h = await setupInheritance(backend)
      try {
        const store = factory(h), first = await store.captureReport(inheritanceCommand)
        expect(first.targets).toEqual(inheritedTargets())
        await cloneInheritanceDonor(h, 'later')
        await h.database.execute("UPDATE media_cleanup_targets SET target_id='later-' || target_id WHERE operation_id='later'")
        for (const status of ['prepared', 'completed']) {
          await h.database.execute(`UPDATE media_cleanup_operations SET status='${status}' WHERE id='report:b'`)
          const before = await inheritanceSnapshot(h)
          expect(await store.captureReport({ ...inheritanceCommand, sha256: 'different', now: '2099' })).toEqual({
            kind: 'existing', operation: { ...first.operation, status }, targets: inheritedTargets(),
          })
          expect(await inheritanceSnapshot(h)).toEqual(before)
        }
      } finally { await h.close() }
    })
    it('B在A捕获前真实认领，来源删后fallback与donor同payload合并为恢复0', async () => {
      const h = await setupInheritance(backend)
      try {
        const earlier = await reserveInheritance(h, 'earlier', 'isolated')
        const donor = await reserveInheritance(h, 'donor-live', 'isolated')
        const store = factory(h)
        const first = await store.captureReport({ operationId: donor.id, sha256: 'different-hash', now: '2035-03-01' })
        expect(earlier.source_upload_expired_at).toBeNull()
        await h.database.execute("DELETE FROM generations WHERE id='isolated'")
        await h.database.execute("DELETE FROM uploads WHERE id='isolated-upload'")
        const before = await inheritanceSnapshot(h)
        const result = await store.captureReport({ operationId: earlier.id, sha256: 'different-hash', now: '2035-03-02' })
        expect(result.targets).toEqual(first.targets.map(row => ({ ...row, operation_id: earlier.id, notify_owner: 0, captured_live: 0 })))
        expect(result.targets).toHaveLength(2)
        const after = await inheritanceSnapshot(h)
        for (const table of ['uploads', 'generations', 'users', 'credit_ledger', 'credit_grants', 'credit_allocations']) expect(after[table]).toEqual(before[table])
      } finally { await h.close() }
    })
    it('合法NULL→known多代继承，来源删除仍闭合', async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute("UPDATE uploads SET sha256=NULL WHERE id='isolated-upload'")
        const unknown = await reserveInheritance(h, 'unknown', 'isolated')
        const store = factory(h)
        const first = await store.captureReport({ operationId: unknown.id, sha256: null, now: '2035-03-01' })
        expect(first.targets.map(row => row.captured_live)).toEqual([1, 1])
        const known = await reserveInheritance(h, 'known', 'isolated')
        const second = await store.captureReport({ operationId: known.id, sha256: 'calculated', now: '2035-03-02' })
        expect(second.targets).toEqual(first.targets.map(row => ({ ...row, operation_id: known.id, notify_owner: 0, captured_live: 0 })))
        const third = await reserveInheritance(h, 'third', 'isolated')
        await h.database.execute("DELETE FROM generations WHERE id='isolated'")
        await h.database.execute("DELETE FROM uploads WHERE id='isolated-upload'")
        await h.database.execute("UPDATE media_cleanup_operations SET status='completed' WHERE id='report:unknown'")
        const before = await inheritanceSnapshot(h)
        const result = await store.captureReport({ operationId: third.id, sha256: null, now: '2035-03-03' })
        expect(result.targets).toEqual(second.targets.map(row => ({ ...row, operation_id: third.id })))
        const after = await inheritanceSnapshot(h)
        for (const table of ['uploads', 'generations', 'users', 'credit_ledger', 'credit_grants', 'credit_allocations']) expect(after[table]).toEqual(before[table])
      } finally { await h.close() }
    })
    for (const kind of ['check', 'unique'] as const) it(`真实尾${kind}原对象stack且所有表整退`, async () => {
      const h = await setupInheritance(backend)
      try {
        await h.database.execute('CREATE TABLE inheritance_tail(ok INTEGER CONSTRAINT inheritance_tail_check CHECK(ok=1), marker TEXT UNIQUE)')
        if (kind === 'unique') await h.database.execute("INSERT INTO inheritance_tail VALUES (1,'duplicate')")
        const body = `INSERT INTO inheritance_tail VALUES (${kind === 'check' ? 0 : 1},'duplicate');`
        if (backend === 'd1') await h.database.execute(`CREATE TRIGGER inheritance_tail AFTER UPDATE ON media_cleanup_operations BEGIN ${body} END`)
        else {
          await h.database.execute(`CREATE FUNCTION inheritance_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`)
          await h.database.execute('CREATE TRIGGER inheritance_tail AFTER UPDATE ON media_cleanup_operations FOR EACH ROW EXECUTE FUNCTION inheritance_tail()')
        }
        let original: unknown, stack: string | undefined
        const before = await inheritanceSnapshot(h)
        const error: unknown = await factory(h, error => { original = error; stack = error instanceof Error ? error.stack : undefined }).captureReport(inheritanceCommand).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original)
        expect(error instanceof Error ? error.stack : undefined).toBe(stack)
        expect(stack).toBeTruthy()
        expect(await inheritanceSnapshot(h)).toEqual(before)
      } finally { await h.close() }
    })
  })
}
