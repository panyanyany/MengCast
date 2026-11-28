import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { createD1GenerationCompletionStore, createPostgresGenerationCompletionStore } from '../../src/server/platform/database/generation-completion-store'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { createD1UploadWriteStore } from '../../src/server/platform/database/d1-upload-write-store'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

export const retentionNow = '2035-02-10T00:00:00.000Z'
export const retentionUploadBefore = '2035-02-03T00:00:00.000Z'
export const retentionOutputBefore = '2035-01-11T00:00:00.000Z'
const old = '2035-01-01T00:00:00.000Z'
const recent = '2035-02-04T00:00:00.000Z'
export type RetentionFixtureMode = 'succeeded' | 'queued'
type Harness = Awaited<ReturnType<typeof createBusinessHarness>>

/** 账务只经既有领域能力写入；夹具不得直接修改三账或复制扣费SQL。 */
async function post(h: Harness, entry: LedgerEntry) {
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry, old))
  else await postPostgresLedger(h.pool!, entry)
}

/** 只准备真实原生状态与完整隔离基线，不实现或调用未来保留期认领。 */
export async function setupMediaRetentionFixture(backend: BusinessBackend, mode: RetentionFixtureMode = 'succeeded') {
  const h = await createBusinessHarness(backend)
  const ids = {
    owner: 'owner', order: 'order', generation: 'source', upload: 'upload',
    pending: 'pending', boundary: 'boundary', recent: 'recent', expired: 'expired',
    otherOwner: 'other', otherOrder: 'other-order', otherGeneration: 'other-source', otherUpload: 'other-upload',
  }
  const keys = {
    upload: "uploads/owner/旧'原图😀", pending: 'uploads/owner/pending', boundary: 'uploads/owner/boundary',
    recent: 'uploads/owner/recent', expired: 'uploads/owner/expired', otherUpload: 'uploads/other/original',
    output: 'outputs/owner/source.mp4', poster: 'outputs/owner/source-share.jpg', backup: 'backups/isolated.sql',
  }
  try {
    await h.seed({ userId: ids.owner, orderId: ids.order, generationId: ids.generation })
    await h.seed({ userId: ids.otherOwner, orderId: ids.otherOrder, generationId: ids.otherGeneration })
    // 隔离任务也真实扣费；其活跃引用只指向隔离上传，不干扰本来源资格。
    for (const userId of [ids.owner, ids.otherOwner]) {
      const generationId = userId === ids.owner ? ids.generation : ids.otherGeneration
      await post(h, { userId, delta: 20, reason: 'purchase', idempotencyKey: `fixture:retention:grant:${userId}` })
      await post(h, { userId, delta: -10, reason: 'generation', refId: generationId,
        idempotencyKey: `generation:${generationId}` })
    }
    const p = (index: number) => h.d1 ? '?' : `$${index}`
    // ready行是可信旧历史，NULL哈希不是当前预约writer的新写入行为。
    const uploads = [
      { id: ids.upload, userId: ids.owner, key: keys.upload, createdAt: old, expiredAt: null },
      { id: ids.boundary, userId: ids.owner, key: keys.boundary, createdAt: retentionUploadBefore, expiredAt: null },
      { id: ids.recent, userId: ids.owner, key: keys.recent, createdAt: recent, expiredAt: null },
      { id: ids.expired, userId: ids.owner, key: keys.expired, createdAt: old, expiredAt: '2035-02-01T00:00:00.000Z' },
      { id: ids.otherUpload, userId: ids.otherOwner, key: keys.otherUpload, createdAt: recent, expiredAt: null },
    ]
    for (const upload of uploads) {
      await h.database.execute(`INSERT INTO uploads
        (id,user_id,r2_key,content_type,size_bytes,sha256,write_state,created_at,expired_at)
        VALUES (${p(1)},${p(2)},${p(3)},'image/png',3,NULL,'ready',${p(4)},${p(5)})`,
      [upload.id, upload.userId, upload.key, upload.createdAt, upload.expiredAt])
    }
    const completion = h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!)
    const access = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
    const upload = h.d1 ? createD1UploadWriteStore(h.d1) : createPostgresUploadWriteStore(h.pool!)
    // pending由真实预约写入旧创建时间，不另设短期取消时限。
    const reserved = await upload.reserve({ id: ids.pending, userId: ids.owner, r2Key: keys.pending,
      contentType: 'image/png', sizeBytes: 3, sha256: 'pending-hash', createdAt: old })
    if (reserved !== 'reserved') throw new Error(`Retention fixture pending reserve failed: ${reserved}`)
    await h.database.execute(`UPDATE generations SET upload_id=${p(1)},created_at=${p(2)},updated_at=${p(3)} WHERE id=${p(4)}`,
      [ids.otherUpload, recent, recent, ids.otherGeneration])
    await h.database.execute(`UPDATE generations SET created_at=${p(1)},updated_at=${p(2)} WHERE id=${p(3)}`,
      [old, old, ids.generation])
    if (mode === 'succeeded') {
      // processing仅是明确的测试起点，不冒充服务商提交；成功写回使用真实完成资格。
      await h.database.execute(`UPDATE generations SET status='processing' WHERE id=${p(1)}`, [ids.generation])
      const completed = await completion.complete({ generationId: ids.generation, userId: ids.owner,
        outputKey: keys.output, costCents: 12, now: old })
      if (!completed) throw new Error('Retention fixture native completion failed')
      const shared = await access.saveShare({ generationId: ids.generation, userId: ids.owner,
        shareId: 'retention-share', posterKey: keys.poster, now: old })
      if (!shared) throw new Error('Retention fixture native share failed')
    }
    // 普通Set只记录受控对象存在，不实现R2、分页或未来删除执行器。
    const present = new Set(Object.values(keys).filter(key => mode === 'succeeded' || (key !== keys.output && key !== keys.poster)))
    return { h, mode, ids, keys, present, now: retentionNow,
      uploadBefore: retentionUploadBefore, outputBefore: retentionOutputBefore,
      native: { completion, access, upload }, before: await recoveryStoreSnapshot(h),
      snapshot: () => recoveryStoreSnapshot(h),
    }
  } catch (error) {
    await h.close()
    throw error
  }
}
