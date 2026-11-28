import type { PoolClient } from 'pg'
import type { SettingRow, SettingsSaveStore } from '../../settings-store'
import { DEFAULT_SETTINGS, mergeSettings, parseSettingsPatch, parseStoredSettings, type SettingKey } from '../../settings-schema'
import { createId } from '../../util'
import { withPostgresTransaction } from './postgres-transactions'

// 固定设置域两整数锁，与生成每日准入及账户锁命名空间分离。
const SETTINGS_LOCK_NAMESPACE = 0x53545447

/** 专用事务锁内读取before，原子保存设置、审计和revision；保存不读写缓存。 */
export function createPostgresSettingsSaveStore(pool: { connect(): Promise<PoolClient> }): SettingsSaveStore {
  return {
    async save({ adminId, patch: input, now }) {
      const patch = parseSettingsPatch(input)
      return withPostgresTransaction(pool, async (database) => {
        await database.query('SELECT pg_advisory_xact_lock($1,$2)', [SETTINGS_LOCK_NAMESPACE, 1])
        const state = await database.first<{ revision: unknown }>('SELECT revision FROM settings_state WHERE id=1')
        if (typeof state?.revision !== 'string' || !state.revision.length) throw new Error('Invalid settings revision')
        const before = mergeSettings(parseStoredSettings(await database.query<SettingRow>('SELECT key,value FROM settings')))
        const changes: Record<string, { from: unknown; to: unknown }> = {}
        for (const [key, value] of Object.entries(patch) as [SettingKey, unknown][])
          if (before[key] !== value) changes[key] = { from: before[key], to: value }
        // 无有效变化保留旧覆盖元信息、审计和版本，不生成可碰撞的新审计ID。
        if (!Object.keys(changes).length) return { changed: false, revision: state.revision }
        const auditId = createId('aud')
        for (const [key, change] of Object.entries(changes) as [SettingKey, { to: unknown }][]) {
          if (change.to === DEFAULT_SETTINGS[key]) await database.execute('DELETE FROM settings WHERE key=$1', [key])
          else await database.execute(`INSERT INTO settings(key,value,updated_by,updated_at) VALUES ($1,$2,$3,$4)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
          [key, JSON.stringify(change.to), adminId, now])
        }
        await database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES ($1,$2,'settings.update','settings','runtime',$3,$4)`, [auditId, adminId, JSON.stringify(changes), now])
        const updated = await database.execute('UPDATE settings_state SET revision=$1 WHERE id=1', [auditId])
        if (updated.changes !== 1) throw new Error('Invalid settings revision')
        return { changed: true, revision: auditId }
      })
    },
  }
}
