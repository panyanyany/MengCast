import type { SettingRow, SettingsSaveStore } from '../../settings-store'
import { DEFAULT_SETTINGS, SETTING_FIELDS, mergeSettings, parseSettingsPatch, parseStoredSettings, type SettingKey } from '../../settings-schema'
import { createId } from '../../util'
import { createD1SettingsStore } from './settings-store'

const knownKeys = SETTING_FIELDS.map((field) => field.key)
const known = new Set<string>(knownKeys)

/** D1 保存使用完整原始快照CAS，预读不等于事务内已授权写入。 */
export function createD1SettingsSaveStore(database: D1Database): SettingsSaveStore {
  const reader = createD1SettingsStore(database)
  return { async save({ adminId, patch: input, now }) {
    const patch = parseSettingsPatch(input)
    for (let attempt = 0; attempt < 3; attempt++) {
      const expected = await reader.readSnapshot()
      const rows = expected.rawRows.filter((row) => known.has(row.key))
      const before = mergeSettings(parseStoredSettings(rows))
      const changes: Record<string, { from: unknown; to: unknown }> = {}
      for (const [key, value] of Object.entries(patch) as [SettingKey, unknown][])
        if (before[key] !== value) changes[key] = { from: before[key], to: value }
      const auditId = createId('aud')
      // 双向集合比较涵盖全部已知行的新增、删除、原始TEXT变化；revision也须匹配。
      const cas = `EXISTS (SELECT 1 FROM settings_state WHERE id=1 AND revision=?)
        AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE json_extract(e.value,'$.key')=s.key
            AND json_extract(e.value,'$.value') IS s.value))
        AND NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE NOT EXISTS
          (SELECT 1 FROM settings s WHERE s.key=json_extract(e.value,'$.key') AND s.value IS json_extract(e.value,'$.value')))`
      const statements = [
        database.prepare(`SELECT t.revision,s.key,s.value FROM settings_state t LEFT JOIN settings s
          ON s.key IN (SELECT value FROM json_each(?)) WHERE t.id=1 ORDER BY s.key`).bind(JSON.stringify(knownKeys)),
        database.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          SELECT ?,?,'settings.update','settings','runtime',?,? WHERE EXISTS (SELECT 1 FROM admin_audit WHERE id=?)
            OR (?<>'{}' AND ${cas})`)
          .bind(auditId, adminId, JSON.stringify(changes), now, auditId, JSON.stringify(changes), expected.revision,
            JSON.stringify(knownKeys), JSON.stringify(rows), JSON.stringify(rows)),
      ]
      // 旧ID即使CAS失败也强制触发原生PK异常，绝不借旧审计授权；本attempt独有审计行授权后续所有写入，不能在首项变更后重新比较旧快照。
      for (const [key, change] of Object.entries(changes) as [SettingKey, { to: unknown }][]) {
        statements.push(change.to === DEFAULT_SETTINGS[key]
          ? database.prepare('DELETE FROM settings WHERE key=? AND EXISTS (SELECT 1 FROM admin_audit WHERE id=?)').bind(key, auditId)
          : database.prepare(`INSERT INTO settings(key,value,updated_by,updated_at)
              SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM admin_audit WHERE id=?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
            .bind(key, JSON.stringify(change.to), adminId, now, auditId))
      }
      statements.push(database.prepare(`UPDATE settings_state SET revision=? WHERE id=1
        AND EXISTS (SELECT 1 FROM admin_audit WHERE id=?)`).bind(auditId, auditId))
      // 末尾约束失败由原生batch回滚；未知错误原样抛出，不当作CAS竞争重试。
      const result = await database.batch<{ revision: string; key: string | null; value: string | null }>(statements)
      const actual = result[0].results
      if (!actual.length || typeof actual[0].revision !== 'string' || !actual[0].revision.length)
        throw new Error('Invalid settings revision')
      const actualRows: SettingRow[] = actual.flatMap((row) => row.key === null ? [] : [{ key: row.key, value: row.value! }])
      // 即使CAS失败，真实批内快照的坏已知值也须先报告，不能重试成默认业务值。
      mergeSettings(parseStoredSettings(actualRows))
      if (result[1].meta.changes) return { changed: true, revision: auditId }
      if (actual[0].revision === expected.revision && JSON.stringify(actualRows) === JSON.stringify(rows))
        return { changed: false, revision: expected.revision }
    }
    throw new Error('Concurrent settings update')
  } }
}
