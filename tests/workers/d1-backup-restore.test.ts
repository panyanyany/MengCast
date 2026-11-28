import { gunzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { seedTakedownRecovery, recoveryIds } from './takedown-recovery-seed'
import { createD1RestoreHarness } from './d1-backup-restore-harness'

const schemaSql = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name"
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`

/** 比较全行且只排序；不删业务列、不从恢复结果回填期望。 */
function ordered(snapshot: Record<string, Record<string, unknown>[]>) {
  return Object.fromEntries(Object.entries(snapshot).map(([table, rows]) => [table,
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]))
}

it('默认Workers真实R2 gzip备份经成熟CLI恢复到独立空D1，全表账务保持且会话不恢复', async () => {
  const source = await setupTakedownRuntimeFixture()
  let target: Awaited<ReturnType<typeof createD1RestoreHarness>> | undefined
  try {
    await seedTakedownRecovery(source.env)
    await source.seedExpiredSession()
    const schema = (await source.env.DB.prepare(schemaSql).all<Record<string, unknown>>()).results
    const tables = schema.filter(row => row.type === 'table').map(row => String(row.name))
    const rows = await source.env.DB.batch<Record<string, unknown>>(tables.map(table => source.env.DB.prepare(`SELECT * FROM ${ident(table)}`)))
    const original: Record<string, Record<string, unknown>[]> = Object.fromEntries(tables.map((table, index) =>
      [table, rows[index].results]))
    expect(original.sessions).toHaveLength(1)
    const owner = original.users.find(row => row.id === recoveryIds.owner)
    expect(owner?.credits).toBe(10)
    expect(original.credit_ledger.reduce((sum, row) => sum + Number(row.delta), 0)).toBe(10)
    expect(original.credit_grants.reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(10)

    // 通过实际已构建默认Worker入口执行备份，不能以Node端直接调用dump代替运行时。
    const response = await fetch(new URL('/api/dev/backup', source.url), { method: 'POST',
      headers: { origin: source.url.origin, 'content-type': 'application/json' }, body: '{}' })
    expect(response.status).toBe(200)
    const summary: { key: string; tables: number; rows: number; bytes: number } = await response.json()
    expect(summary.key).toBe(source.todayBackupKey)
    expect(summary.tables).toBe(tables.length)
    expect(summary.rows).toBe(Object.entries(original).filter(([table]) => table !== 'sessions')
      .reduce((sum, [, values]) => sum + values.length, 0))
    const object = await source.env.MEDIA.get(summary.key)
    expect(object).not.toBeNull()
    const bytes = new Uint8Array(await object!.arrayBuffer())
    expect(bytes.byteLength).toBe(summary.bytes)
    expect(object!.httpMetadata?.contentType).toBe('application/gzip')
    expect(gunzipSync(bytes).toString('utf8')).toMatch(/^-- D1 backup /)

    target = await createD1RestoreHarness()
    await target.restore(bytes)
    expect(await target.schema()).toEqual(schema)
    expect(ordered(await target.snapshot(tables))).toEqual(ordered({ ...original, sessions: [] }))
    // 导出与恢复都不得改源账务/会话；完整表比较包含迁移、guard和业务审计表。
    const after = await source.env.DB.batch<Record<string, unknown>>(tables.map(table => source.env.DB.prepare(`SELECT * FROM ${ident(table)}`)))
    expect(ordered(Object.fromEntries(tables.map((table, index) => [table, after[index].results])))).toEqual(ordered(original))
  } finally {
    try { await target?.close() } finally { await source.close() }
  }
}, 180_000)
