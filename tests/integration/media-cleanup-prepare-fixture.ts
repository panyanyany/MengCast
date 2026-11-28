import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import type { StorageCapability, StoredObject } from '../../src/server/platform/contracts'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { createD1MediaCleanupQueryStore, createPostgresMediaCleanupQueryStore } from '../../src/server/platform/database/media-cleanup-query-store'
import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createD1MediaCleanupFinishStore } from '../../src/server/platform/database/d1-media-cleanup-finish-store'
import { createPostgresMediaCleanupFinishStore } from '../../src/server/platform/database/postgres-media-cleanup-finish-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { missingRefundSnapshot } from './missing-generation-refund-contract'
import { deleteCleanupAccount } from './cleanup-refund-service-contract'

export const prepareNow = '2035-01-05T00:00:00.000Z'
export const prepareDigest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
export { missingRefundSnapshot as prepareSnapshot }
export type PrepareFixtureMode = 'unknown' | 'known' | 'empty_hash' | 'empty_key' | 'expired' | 'historical_missing_upload'
type Harness = Awaited<ReturnType<typeof createBusinessHarness>>
type Snapshot = Awaited<ReturnType<typeof missingRefundSnapshot>>

/** 受控get只返回标准真实字节流；每次读取新流，不伪装R2或驱动结果。 */
export function createPrepareObjectRecorder() {
  const keys: string[] = []
  let present = true, failGet = false, failBody = false
  let getError: unknown, bodyError: unknown
  let boundary: { entered(): void; gate: Promise<void> } | undefined
  const objects: Pick<StorageCapability, 'get'> = { async get(key) {
    keys.push(key)
    if (boundary) { boundary.entered(); await boundary.gate }
    if (failGet) throw getError
    if (!present) return null
    let reads = 0
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (reads++ === 0) controller.enqueue(new Uint8Array([97]))
      else if (failBody) controller.error(bodyError)
      else { controller.enqueue(new Uint8Array([98, 99])); controller.close() }
    } })
    const object: StoredObject = { body, size: 3, contentType: 'application/octet-stream' }
    return object
  } }
  return { objects, keys,
    /** 缺对象仅改变外部受控状态，不改变冻结计划。 */
    missing() { present = false },
    /** get错误按原对象抛出，必须显式恢复后才重试读取。 */
    failGet(error: unknown) { failGet = true; getError = error },
    /** 真实流先交付一块，再由controller.error传递同一未知异常。 */
    failStream(error: unknown) { failBody = true; bodyError = error },
    /** 恢复只处理外部故障，不触碰数据库或已经冻结的来源。 */
    recover() { present = true; failGet = false; failBody = false },
    /** 只停get外部边界；调用方finally必须先release再await任务和close。 */
    pause() {
      let release: () => void = () => {}, entered: () => void = () => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      const reached = new Promise<void>(resolve => { entered = resolve })
      boundary = { entered, gate }
      return { reached, release }
    },
  }
}

/** 所有业务动作使用原生存储；不实现后继prepare或替换真实事务返回。 */
function native(h: Harness) {
  const query = h.d1 ? createD1MediaCleanupQueryStore(h.d1) : createPostgresMediaCleanupQueryStore(h.pool!)
  const claims = h.d1 ? createD1MediaCleanupReportStore(h.d1) : createPostgresMediaCleanupReportStore(h.pool!)
  const capture = h.d1 ? createD1MediaCleanupCaptureStore(h.d1) : createPostgresMediaCleanupCaptureStore(h.pool!)
  const finish = h.d1 ? createD1MediaCleanupFinishStore(h.d1) : createPostgresMediaCleanupFinishStore(h.pool!)
  const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  const access = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
  return { query, claims, capture, finish, failure, access }
}

/** 独立基线在第一次认领前就确定NULL hash；其他hash/账户的媒体全行隔离。 */
export async function setupCleanupPrepareFixture(backend: BusinessBackend, mode: PrepareFixtureMode = 'unknown') {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'source' })
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2035')")
    for (const entry of [
      { userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'fixture:prepare:grant' },
      { userId: 'owner', delta: -10, reason: 'generation', refId: 'source', idempotencyKey: 'generation:source' },
    ] satisfies LedgerEntry[]) {
      if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
      else await postPostgresLedger(h.pool!, entry)
    }
    const hash = mode === 'known' ? prepareDigest : mode === 'empty_hash' ? '' : null
    const key = mode === 'empty_key' ? '' : 'uploads/frozen'
    const expired = mode === 'expired' ? '2035-01-01' : null
    const p = (i: number) => h.d1 ? '?' : `$${i}`
    // 缺上传是显式旧孤立来源边界，不声称当前上传writer会新建这种历史。
    if (mode !== 'historical_missing_upload') await h.database.execute(`INSERT INTO uploads
      (id,user_id,r2_key,content_type,size_bytes,sha256,expired_at,created_at)
      VALUES ('upload','owner',${p(1)},'image/png',3,${p(2)},${p(3)},'2035')`, [key, hash, expired])
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at)
      VALUES ('isolated-upload','other','uploads/isolated','image/png',9,'different-hash','2035')`)
    await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,output_r2_key,share_poster_key,created_at,updated_at)
      VALUES ('finished','owner','style','short',5,0,'upload','mock','succeeded','outputs/final','outputs/poster','2035','2035'),
      ('isolated','other','style','short',5,0,'isolated-upload','mock','succeeded','outputs/isolated','posters/isolated','2035','2035')`)
    await h.database.execute(`INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,generation_id,reason,due_at,created_at)
      VALUES ('prepare','举报人','reporter@example.com','ref','source','copyright','2036','2035')`)
    const stores = native(h)
    const claim = await stores.claims.reserveReport({ reportId: 'prepare', action: 'remove', generationId: null,
      adminId: 'first-admin', note: '原说明', now: '2035-01-02' })
    if (claim.kind !== 'reserved') throw new Error('Prepare fixture did not reserve a fresh remove plan')
    const operation = claim.operation
    return { h, operation, native: stores, recorder: createPrepareObjectRecorder(), before: await missingRefundSnapshot(h),
      /** 真退款后核终态再原生DELETE；不手删仍排队的来源。 */
      async deleteSource() {
        await stores.failure.fail({ generationId: 'source', code: 'content_removed', message: 'Removed', now: prepareNow })
        const source = await stores.access.findOwned('source', 'owner')
        if (source?.status !== 'failed' || source.refunded !== 1) throw new Error('Source deletion requires actual refunded terminal state')
        if (!await stores.access.deleteOwned({ generationId: 'source', userId: 'owner', now: prepareNow })) {
          throw new Error('Native terminal source deletion did not remove the source')
        }
      },
      /** 原子注销真实移除source/upload并回收余额，冻结来源仍保留。 */
      deleteAccount: () => deleteCleanupAccount(h),
    }
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 原生capture独立允许字段；完整财务、其他计划及非目标十六表保持。 */
export function expectedPrepareCapture(before: Snapshot, operation: MediaCleanupOperationRow, hash: string | null): Snapshot {
  const uploads = before.uploads.filter(u => u.expired_at === null
    && (u.id === operation.source_upload_id || (hash !== null && u.sha256 === hash)))
  const matches = new Set(before.uploads.filter(u => u.id === operation.source_upload_id
    || (hash !== null && u.sha256 === hash)).map(u => u.id))
  const generations = before.generations.filter(g => g.removed_at === null
    && (g.id === operation.source_id || matches.has(g.upload_id) || g.upload_id === operation.source_upload_id))
  const targets = [
    ...generations.map(g => ({ operation_id: operation.id, kind: 'generation', target_id: g.id, user_id: g.user_id,
      r2_key: g.output_r2_key, poster_key: g.share_poster_key, refund_required: ['queued', 'processing'].includes(String(g.status)) ? 1 : 0,
      notify_owner: ['queued', 'processing'].includes(String(g.status)) || (g.output_r2_key !== null && g.output_r2_key !== '') ? 1 : 0, captured_live: 1 })),
    ...uploads.map(u => ({ operation_id: operation.id, kind: 'upload', target_id: u.id, user_id: u.user_id,
      r2_key: u.r2_key, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 })),
  ]
  if (operation.source_upload_id !== null && operation.source_user_id !== null && operation.source_r2_key !== null
    && operation.source_upload_expired_at === null && !before.uploads.some(u => u.id === operation.source_upload_id)) {
    targets.push({ operation_id: operation.id, kind: 'upload', target_id: operation.source_upload_id,
      user_id: operation.source_user_id, r2_key: operation.source_r2_key, poster_key: null,
      refund_required: 0, notify_owner: 0, captured_live: 0 })
  }
  // 本独立基本夹具没有donor；后继若引入继承须另用真实继承合同，不能在此默猜借来范围。
  return { ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(o => o.id === operation.id
      ? { ...o, sha256: hash, status: 'prepared', prepared_at: prepareNow } : o),
    media_cleanup_targets: [...before.media_cleanup_targets, ...targets],
    uploads: before.uploads.map(u => uploads.some(target => target.id === u.id) ? { ...u, expired_at: prepareNow } : u),
    generations: before.generations.map(g => generations.some(target => target.id === g.id)
      ? { ...g, removed_at: prepareNow, updated_at: prepareNow } : g),
    blocked_media: hash === null || before.blocked_media.some(b => b.sha256 === hash) ? before.blocked_media
      : [...before.blocked_media, { sha256: hash, takedown_id: operation.report_id, created_at: prepareNow }],
  }
}
