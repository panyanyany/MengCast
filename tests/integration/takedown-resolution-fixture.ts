import type { MediaCleanupReportClaimCommand } from '../../src/server/media-cleanup-store'
import type { StorageCapability } from '../../src/server/platform/contracts'
import { createD1CleanupRefundIdentityStore, createPostgresCleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import type { BusinessBackend } from './business-harness'
import { setupCleanupPrepareFixture, prepareNow, type PrepareFixtureMode } from './media-cleanup-prepare-fixture'
import { missingRefundSnapshot } from './missing-generation-refund-contract'

export { prepareNow as resolutionNow, prepareDigest, expectedPrepareCapture } from './media-cleanup-prepare-fixture'
export { missingRefundSnapshot as resolutionSnapshot }
type Snapshot = Awaited<ReturnType<typeof missingRefundSnapshot>>

/** 外部门只暂停存储调用；调用方必须finally释放，再等待任务及关闭数据库。 */
function createBoundary() {
  let entered: () => void = () => {}
  let release: () => void = () => {}
  const reached = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  return { reached, release, async wait() { entered(); await gate } }
}

/** 物理键来自真实上传和成片行；同一bucket同时服务get和delete，不复活成功删除的键。 */
function createResolutionBucket(before: Snapshot, reader: Awaited<ReturnType<typeof setupCleanupPrepareFixture>>['recorder']) {
  const present = new Set<string>()
  for (const upload of before.uploads) {
    if (typeof upload.r2_key === 'string') present.add(upload.r2_key)
  }
  for (const generation of before.generations) {
    if (typeof generation.output_r2_key === 'string') present.add(generation.output_r2_key)
    if (typeof generation.share_poster_key === 'string') present.add(generation.share_poster_key)
  }
  const gets: string[] = []
  const deletes: string[] = []
  const deleted: string[] = []
  const failures = new Map<string, unknown>()
  let getBoundary: ReturnType<typeof createBoundary> | undefined
  let deleteBoundary: ReturnType<typeof createBoundary> | undefined
  const objects: Pick<StorageCapability, 'get' | 'delete'> = {
    async get(key) {
      gets.push(key)
      const boundary = getBoundary
      getBoundary = undefined
      await boundary?.wait()
      if (!present.has(key)) return null
      return reader.objects.get(key)
    },
    async delete(key) {
      deletes.push(key)
      const boundary = deleteBoundary
      deleteBoundary = undefined
      await boundary?.wait()
      if (failures.has(key)) throw failures.get(key)
      present.delete(key)
      deleted.push(key)
    },
  }
  return {
    objects, present, gets, deletes, deleted,
    /** 缺对象是外部状态，不改冻结来源；不存在的键仍可幂等删除。 */
    missing(key: string) { present.delete(key) },
    /** 保留get及真实stream的未知错误对象，恢复故障不恢复已删物理键。 */
    failGet: reader.failGet,
    failStream: reader.failStream,
    recoverRead: reader.recover,
    /** 单键错误持续到显式恢复；其它键可已成功删除。 */
    failDelete(key: string, error: unknown) { failures.set(key, error) },
    recoverDelete(key: string) { failures.delete(key) },
    /** 仅暂停下一次get；第二调用共享物理状态但不被同一门阻塞。 */
    pauseGet() {
      getBoundary = createBoundary()
      return getBoundary
    },
    /** 仅暂停下一次delete，允许门外第二调用完成并验证实际提交。 */
    pauseDelete() {
      deleteBoundary = createBoundary()
      return deleteBoundary
    },
  }
}

/** 新目标举报尚未认领；prepare原reserved计划完整保留，作为隔离非目标。 */
export async function setupTakedownResolutionFixture(
  backend: BusinessBackend,
  mode: PrepareFixtureMode = 'unknown',
) {
  const base = await setupCleanupPrepareFixture(backend, mode)
  const { h } = base
  const p = (index: number) => h.d1 ? '?' : `$${index}`
  try {
    /** 新举报可真实关联任务或完全没有来源，供reject两种合法认领使用。 */
    async function addReport(reportId: string, generationId: string | null = 'source') {
      await h.database.execute(`INSERT INTO takedown_requests
        (id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
        VALUES (${p(1)},'举报人','reporter@example.com','ref',${p(2)},'copyright','2036','2035')`,
      [reportId, generationId])
    }
    await addReport('resolution')
    const before = await missingRefundSnapshot(h)
    const bucket = createResolutionBucket(before, base.recorder)
    const identity = h.d1
      ? createD1CleanupRefundIdentityStore(h.d1)
      : createPostgresCleanupRefundIdentityStore(h.pool!)
    const { claims, query, capture, finish, failure } = base.native
    const dependencies = {
      claims, query, capture, refund: { identity, failure, history: failure }, finish,
      objects: bucket.objects,
    }
    const command: MediaCleanupReportClaimCommand = {
      reportId: 'resolution', action: 'remove', generationId: null,
      adminId: 'resolution-admin', note: '处理说明', now: prepareNow,
    }
    return {
      h, dependencies, bucket, before, command, addReport,
      defaultOperation: base.operation,
      defaultReportId: 'prepare',
      reportId: 'resolution',
      deleteSource: base.deleteSource,
      deleteAccount: base.deleteAccount,
      /** 原生认领及冻结字段由真实存储返回；不实现未来resolve编排。 */
      reserve(overrides: Partial<MediaCleanupReportClaimCommand> = {}) {
        return claims.reserveReport({ ...command, ...overrides })
      },
      /** 显式历史缺报告状态，仅诊断恢复；不声称产品提供删除举报端点。 */
      async removeReportHistory(reportId = command.reportId) {
        await h.database.execute(`DELETE FROM takedown_requests WHERE id=${p(1)}`, [reportId])
      },
      /** 原生事务尾部CHECK只在目标完成时触发，观察回滚和真实driver错误。 */
      async installFinishFailure() {
        await h.database.execute('CREATE TABLE resolution_tail(ok INTEGER CONSTRAINT resolution_tail_check CHECK(ok=1))')
        if (h.d1) {
          await h.database.execute(`CREATE TRIGGER resolution_tail AFTER UPDATE ON media_cleanup_operations
            WHEN NEW.id='report:resolution' AND NEW.status='completed'
            BEGIN INSERT INTO resolution_tail VALUES (0); END`)
        } else {
          await h.database.execute(`CREATE FUNCTION resolution_tail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.id='report:resolution' AND NEW.status='completed' THEN
              INSERT INTO resolution_tail VALUES (0); END IF; RETURN NEW; END $$`)
          await h.database.execute(`CREATE TRIGGER resolution_tail AFTER UPDATE ON media_cleanup_operations
            FOR EACH ROW EXECUTE FUNCTION resolution_tail()`)
        }
      },
      /** 仅移除本夹具自身故障，保留已经提交的退款、捕获与物理删除。 */
      async recoverFinish() {
        await h.database.execute(`DROP TRIGGER resolution_tail${h.d1 ? '' : ' ON media_cleanup_operations'}`)
      },
    }
  } catch (error) {
    await h.close()
    throw error
  }
}
