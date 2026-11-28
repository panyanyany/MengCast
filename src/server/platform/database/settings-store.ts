import type { SettingRow, SettingOverride, SettingsStore } from '../../settings-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 仅执行具体设置读取，不解析 JSON 或参与缓存及保存。 */
function createSettingsStore(database: RuntimeDatabase): Omit<SettingsStore, 'readSnapshot'> {
  return {
    async readRevision() {
      const row = await database.first<{ revision: unknown }>('SELECT revision FROM settings_state WHERE id=1')
      return requireRevision(row?.revision)
    },
    loadRows() {
      return database.query<SettingRow>('SELECT key,value FROM settings')
    },
    listOverrides() {
      // 修改人可能已删除，LEFT JOIN 保留覆盖行；显式引用 camelCase 兼容 PG。
      return database.query<SettingOverride>(`SELECT s.key,s.updated_at AS "updatedAt",u.email AS "updatedBy"
        FROM settings s LEFT JOIN users u ON u.id=s.updated_by ORDER BY s.key`)
    },
  }
}

/** 缺失或受损的版本状态必须显式失败，不能选择默认缓存版本。 */
function requireRevision(revision: unknown): string {
  if (typeof revision !== 'string' || !revision.length) throw new Error('Invalid settings revision')
  return revision
}

/** Workers 在同一原生batch事务中读取版本和原始行。 */
export function createD1SettingsStore(database: D1Database): SettingsStore {
  return {
    ...createSettingsStore(createD1Database(database)),
    async readSnapshot() {
      const [state, settings] = await database.batch<{ revision: unknown } | SettingRow>([
        database.prepare('SELECT revision FROM settings_state WHERE id=1'),
        database.prepare('SELECT key,value FROM settings ORDER BY key'),
      ])
      const row = state.results[0]
      const revision = requireRevision(row && 'revision' in row ? row.revision : undefined)
      const rawRows = settings.results.map((setting) => {
        if (!('key' in setting)) throw new Error('Invalid settings row')
        return setting
      })
      return { revision, rawRows }
    },
  }
}

/** PostgreSQL 单句聚合在同个语句快照读取版本和行，空设置仍保留状态行。 */
export function createPostgresSettingsStore(connection: PostgresConnection): SettingsStore {
  const database = createPostgresDatabase(connection)
  return {
    ...createSettingsStore(database),
    async readSnapshot() {
      const row = await database.first<{ revision: unknown; rawRows: SettingRow[] }>(`SELECT s.revision,
        COALESCE((SELECT json_agg(json_build_object('key',key,'value',value) ORDER BY key) FROM settings), '[]'::json) AS "rawRows"
        FROM settings_state s WHERE s.id=1`)
      return { revision: requireRevision(row?.revision), rawRows: row!.rawRows }
    },
  }
}
