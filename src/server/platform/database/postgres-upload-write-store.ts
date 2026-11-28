import type { PoolClient } from 'pg'
import type { UploadWriteStore } from '../../upload-write-store'
import type { RuntimeDatabase } from './contracts'
import { withPostgresTransaction } from './postgres-transactions'
import { lockMediaHashes } from './media-hash-locks'

/** 账户锁先于哈希锁与上传锁；等待后读取当前账户状态，不依赖外部预检。 */
async function activeAccount(db: RuntimeDatabase, userId: string) {
  const user = await db.first<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR UPDATE', [userId])
  return user?.status === 'active'
}
/** 原生单次阻断查询；事务写路径在取得共用哈希锁后调用。 */
async function isBlocked(db: RuntimeDatabase, sha256: string | null) {
  return sha256 !== null && (await db.first('SELECT 1 FROM blocked_media WHERE sha256=$1', [sha256])) !== null
}
/** 专用连接事务共用固定账户→媒体哈希→上传锁顺序，未知驱动异常保留原对象。 */
export function createPostgresUploadWriteStore(pool: { connect(): Promise<PoolClient> }): UploadWriteStore {
  return {
    reserve(c) {
      return withPostgresTransaction(pool, async db => {
        if (!await activeAccount(db,c.userId)) return 'account_disabled'
        await lockMediaHashes(db,[c.sha256])
        if (await isBlocked(db,c.sha256)) return 'content_blocked'
        await db.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,sha256,created_at,write_state)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')`,[c.id,c.userId,c.r2Key,c.contentType,c.sizeBytes,c.sha256,c.createdAt])
        return 'reserved'
      })
    },
    activate(c) {
      return withPostgresTransaction(pool, async db => {
        if (!await activeAccount(db,c.userId)) return 'account_disabled'
        // 先按owner发现持久哈希，不能先锁上传再取哈希锁，亦不能泄露他人阻断状态。
        const discovered = await db.first<{ sha256: string | null }>('SELECT sha256 FROM uploads WHERE id=$1 AND user_id=$2', [c.id,c.userId])
        if (!discovered) return 'invalid_upload'
        if (discovered.sha256 !== null) await lockMediaHashes(db,[discovered.sha256])
        const upload = await db.first<{ user_id: string; sha256: string | null; expired_at: string | null }>(
          'SELECT user_id,sha256,expired_at FROM uploads WHERE id=$1 FOR UPDATE',[c.id])
        if (!upload || upload.user_id !== c.userId) return 'invalid_upload'
        // 哈希按协议不可变；异常变化时旧锁不构成授权，明确报告一致性错误。
        if (upload.sha256 !== discovered.sha256) throw new Error('Upload media hash changed while acquiring locks')
        if (upload.expired_at !== null) return 'invalid_upload'
        if (await isBlocked(db,upload.sha256)) return 'content_blocked'
        await db.execute("UPDATE uploads SET write_state='ready' WHERE id=$1",[c.id])
        return 'ready'
      })
    },
    // 普通预检不取得写入授权，预约和激活必须在事务内再次查询。
    isBlocked: sha256 => withPostgresTransaction(pool,db => isBlocked(db,sha256)),
  }
}
