import { describe, expect, it } from 'vitest'
import type { MediaCleanupFinishStore } from '../../src/server/media-cleanup-store'
import type { BusinessBackend } from './business-harness'
import { finishCommand, finishSnapshot, setupFinishFixture, type FinishFactory, type FinishHarness } from './media-cleanup-finish-fixture'

/** 精确比较成功允许的字段；其它业务、分享、财务和副作用表必须全行保持不变。 */
async function assertFinished(h: FinishHarness, store: MediaCleanupFinishStore) {
  const before = await finishSnapshot(h), op = before.media_cleanup_operations[0]
  const operation = { ...op, status: 'completed', completed_at: finishCommand.now }
  const original = before.takedown_requests[0]
  const report = original ? { ...original, status: op.action === 'remove' ? 'removed' : 'rejected',
    generation_id: op.source_id, resolved_by: op.admin_id, resolution_note: op.resolution_note, resolved_at: finishCommand.now } : null
  const targeted = new Set(before.media_cleanup_targets.filter(row => row.kind === 'generation').map(row => row.target_id))
  expect(await store.finishReport(finishCommand)).toEqual({ kind: 'completed', operation, report })
  expect(await finishSnapshot(h)).toEqual({ ...before,
    media_cleanup_operations: [operation], takedown_requests: report ? [report] : [],
    generations: before.generations.map(row => targeted.has(row.id)
      ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: finishCommand.now } : row),
  })
}

/** 共享业务合同只在后继真实工厂注册后执行；本文件本身不提供适配器或假成功。 */
export function registerMediaCleanupFinishContract(backend: BusinessBackend, factory: FinishFactory) {
  describe(`${backend}下架完成写回合同`, () => {
    for (const action of ['remove', 'reject'] as const) {
      it(`${action}原生阶段完成只改约定字段，保留原actor/note和完整财务`, async () => {
        const h = await setupFinishFixture(backend, action)
        try { await assertFinished(h, factory(h)) } finally { await h.close() }
      })
      it(`${action}completed重试返回原时间及当前真实report，不再检查或修改后来来源`, async () => {
        const h = await setupFinishFixture(backend, action)
        try {
          const store = factory(h), first = await store.finishReport(finishCommand)
          expect(first.kind).toBe('completed')
          expect(await store.finishReport({ ...finishCommand, now: '2098' })).toEqual({ ...first, kind: 'existing' })
          await h.database.execute("UPDATE generations SET output_r2_key='later-key',removed_at=NULL")
          await h.database.execute("DELETE FROM takedown_requests WHERE id='report'")
          const before = await finishSnapshot(h)
          expect(await store.finishReport({ ...finishCommand, now: '2099' })).toEqual({ kind: 'existing', operation: first.operation, report: null })
          expect(await finishSnapshot(h)).toEqual(before)
        } finally { await h.close() }
      })
      for (const nullable of [false, true]) it(`${action}批首已精确等价决议可完成，NULL字段=${nullable}`, async () => {
        const h = await setupFinishFixture(backend, action)
        try {
          if (nullable) await h.database.execute('UPDATE media_cleanup_operations SET source_id=NULL,admin_id=NULL,resolution_note=NULL')
          await equivalentReport(h, backend)
          await assertFinished(h, factory(h))
        } finally { await h.close() }
      })
      it(`${action}真实report已删仍完成且不编造收件人`, async () => {
        const h = await setupFinishFixture(backend, action)
        try {
          await h.database.execute("DELETE FROM takedown_requests WHERE id='report'")
          await assertFinished(h, factory(h))
        } finally { await h.close() }
      })
    }
    for (const cleared of ['output_r2_key', 'share_poster_key', 'both']) it(`原键已NULL仍可完成：${cleared}`, async () => {
      const h = await setupFinishFixture(backend)
      try {
        const fields = cleared === 'both' ? 'output_r2_key=NULL,share_poster_key=NULL' : `${cleared}=NULL`
        await h.database.execute(`UPDATE generations SET ${fields} WHERE id='finished'`)
        await assertFinished(h, factory(h))
      } finally { await h.close() }
    })
    it('源生成及上传已物理删除，持久目标仍保留且不复活账户或余额', async () => {
      const h = await setupFinishFixture(backend)
      try {
        await h.database.execute('DELETE FROM generations')
        await h.database.execute('DELETE FROM uploads')
        await assertFinished(h, factory(h))
      } finally { await h.close() }
    })
    const conflicts = {
      status: "status='rejected'", source: "generation_id='different'", actor: "resolved_by='new-admin'",
      note: 'resolution_note=NULL', time: "resolved_at='different'",
    }
    for (const [name, change] of Object.entries(conflicts)) it(`已决议${name}异值拒绝且所有表零写`, async () => {
      const h = await setupFinishFixture(backend)
      try {
        await equivalentReport(h, backend)
        await h.database.execute(`UPDATE takedown_requests SET ${change}`)
        await assertRejected(h, factory(h))
      } finally { await h.close() }
    })
    const invalidTargets = {
      output: "UPDATE generations SET output_r2_key='new-key' WHERE id='finished'",
      poster: "UPDATE generations SET share_poster_key='new-poster' WHERE id='finished'",
      nullSnapshot: "UPDATE generations SET output_r2_key='new-key' WHERE id='source'",
      genOwner: "UPDATE generations SET user_id='other' WHERE id='finished'",
      genVisible: "UPDATE generations SET removed_at=NULL WHERE id='finished'",
      refundFlag: "UPDATE generations SET refunded=0 WHERE id='source'",
      refundStatus: "UPDATE generations SET status='succeeded' WHERE id='source'",
      uploadOwner: "UPDATE uploads SET user_id='other'",
      uploadKey: "UPDATE uploads SET r2_key='different'",
      uploadVisible: 'UPDATE uploads SET expired_at=NULL',
    }
    for (const [name, sql] of Object.entries(invalidTargets)) it(`当前目标${name}不合法，不能清新对象或半提交`, async () => {
      const h = await setupFinishFixture(backend)
      try {
        // 显式损坏资格只用于拒绝测试；正常退款夹具始终调用真实原路退款入口。
        await h.database.execute(sql)
        await assertRejected(h, factory(h))
      } finally { await h.close() }
    })
    it('捕获后未调用真实退款不能完成，余额流水批次与所有元数据零写', async () => {
      const h = await setupFinishFixture(backend, 'remove', false)
      try { await assertRejected(h, factory(h)) } finally { await h.close() }
    })
    const invalidOperations = {
      missing: ['DELETE FROM media_cleanup_targets', 'DELETE FROM media_cleanup_operations'],
      kind: ["UPDATE media_cleanup_operations SET kind='retention_upload'"],
      action: ['UPDATE media_cleanup_operations SET action=NULL'],
      removeReserved: ["UPDATE media_cleanup_operations SET status='reserved'"],
    }
    for (const [name, sql] of Object.entries(invalidOperations)) it(`操作${name}拒绝且所有表零写`, async () => {
      const h = await setupFinishFixture(backend)
      try {
        for (const statement of sql) await h.database.execute(statement)
        await assertRejected(h, factory(h))
      } finally { await h.close() }
    })
    for (const bad of ['prepared', 'targets']) it(`reject异常${bad}拒绝，不隐式结算媒体`, async () => {
      const h = await setupFinishFixture(backend, 'reject')
      try {
        if (bad === 'prepared') await h.database.execute("UPDATE media_cleanup_operations SET status='prepared'")
        else await h.database.execute("INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id) VALUES ('report:report','generation','source','owner')")
        await assertRejected(h, factory(h))
      } finally { await h.close() }
    })
    for (const kind of ['check', 'unique'] as const) it(`未知尾${kind}保驱动原对象stack并回滚全部媒体、报告、财务`, async () => {
      const h = await setupFinishFixture(backend)
      try {
        await h.database.execute('CREATE TABLE finish_tail(ok INTEGER CONSTRAINT finish_tail_check CHECK(ok=1), marker TEXT UNIQUE)')
        if (kind === 'unique') await h.database.execute("INSERT INTO finish_tail VALUES (1,'duplicate')")
        const body = `INSERT INTO finish_tail VALUES (${kind === 'check' ? 0 : 1},'duplicate');`
        if (backend === 'd1') await h.database.execute(`CREATE TRIGGER finish_tail AFTER UPDATE ON media_cleanup_operations BEGIN ${body} END`)
        else {
          await h.database.execute(`CREATE FUNCTION finish_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`)
          await h.database.execute('CREATE TRIGGER finish_tail AFTER UPDATE ON media_cleanup_operations FOR EACH ROW EXECUTE FUNCTION finish_tail()')
        }
        let original: unknown, stack: string | undefined
        const store = factory(h, error => { original = error; stack = error instanceof Error ? error.stack : undefined })
        const before = await finishSnapshot(h)
        const error: unknown = await store.finishReport(finishCommand).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original)
        expect(String(error)).toContain(kind === 'check' ? 'finish_tail_check' : backend === 'd1' ? 'finish_tail.marker' : 'finish_tail_marker_key')
        expect((error as Error).stack).toBe(stack)
        expect(stack).toBeTruthy()
        expect(await finishSnapshot(h)).toEqual(before)
      } finally { await h.close() }
    })
  })
}

/** 只有精确决议兼容；用NULL安全的持久op值和绑定时间建立批首等价场景。 */
async function equivalentReport(h: FinishHarness, backend: BusinessBackend) {
  await h.database.execute(`UPDATE takedown_requests SET
    status=(SELECT CASE action WHEN 'remove' THEN 'removed' ELSE 'rejected' END FROM media_cleanup_operations),
    generation_id=(SELECT source_id FROM media_cleanup_operations), resolved_by=(SELECT admin_id FROM media_cleanup_operations),
    resolution_note=(SELECT resolution_note FROM media_cleanup_operations), resolved_at=${backend === 'd1' ? '?' : '$1'}`,
  [finishCommand.now])
}

/** 一致性拒绝必须是明确异常，不能先部分提交再用返回值表示失败。 */
async function assertRejected(h: FinishHarness, store: MediaCleanupFinishStore) {
  const before = await finishSnapshot(h)
  await expect(store.finishReport(finishCommand)).rejects.toThrow()
  expect(await finishSnapshot(h)).toEqual(before)
}
