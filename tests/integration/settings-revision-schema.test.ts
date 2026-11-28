import { DatabaseSync } from 'node:sqlite'
import { readFile, readdir, mkdtemp, mkdir, copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { migrate } from '../unit/d1-sqlite'
import { createBusinessHarness } from './business-harness'
import { createPostgresHarness } from './postgres-harness'

for (const backend of ['d1', 'postgres'] as const) describe(`设置版本schema ${backend}`, () => {
  it('初始化唯一版本，并拒绝非法单行身份和空版本；合法版本可更新', async () => {
    const h = await createBusinessHarness(backend)
    try {
      expect(await h.database.query('SELECT id,revision FROM settings_state')).toEqual([{ id: 1, revision: 'initial' }])
      await expect(h.database.execute("INSERT INTO settings_state VALUES (2,'second')")).rejects.toThrow()
      await expect(h.database.execute("INSERT INTO settings_state VALUES (1,'duplicate')")).rejects.toThrow()
      await expect(h.database.execute("UPDATE settings_state SET revision='' WHERE id=1")).rejects.toThrow()
      await expect(h.database.execute('UPDATE settings_state SET revision=NULL WHERE id=1')).rejects.toThrow()
      expect(await h.database.query('SELECT id,revision FROM settings_state')).toEqual([{ id: 1, revision: 'initial' }])
      await h.database.execute("UPDATE settings_state SET revision='audit-42' WHERE id=1")
      expect(await h.database.query('SELECT id,revision FROM settings_state')).toEqual([{ id: 1, revision: 'audit-42' }])
    } finally { await h.close() }
  })
})

const settingsSeed = "INSERT INTO settings VALUES ('maintenance','true','admin','2026-10-27')"
const auditSeed = "INSERT INTO admin_audit VALUES ('old-audit','admin','settings.update','settings','runtime','{}','2026-10-27')"

it('SQLite真实旧schema升级保留设置与审计，迁移SQL不依赖IF NOT EXISTS', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db, 1, 24)
    db.exec(settingsSeed)
    db.exec(auditSeed)
    db.exec(await readFile('migrations/0025_settings_revision.sql', 'utf8'))
    expect(db.prepare('SELECT id,revision FROM settings_state').all()).toEqual([{ id: 1, revision: 'initial' }])
    expect(db.prepare('SELECT key,value FROM settings').all()).toEqual([{ key: 'maintenance', value: 'true' }])
    expect(db.prepare('SELECT id,action FROM admin_audit').all()).toEqual([{ id: 'old-audit', action: 'settings.update' }])
  } finally { db.close() }
})

it('PostgreSQL真实旧schema升级保留设置与审计，已应用迁移重跑跳过且版本不重置', async () => {
  const h = await createPostgresHarness()
  const root = '.tmp/static-frontend-vps-api/S32.2.1'
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'old-migrations-'))
  const client = await h.pool.connect()
  try {
    // 旧目录仅复制已发布迁移，先真实建立旧schema，再由正式runner执行新迁移。
    for (const filename of (await readdir('migrations/postgres')).filter((name) => /^000[1-8]_.*\.sql$/.test(name)))
      await copyFile(join('migrations/postgres', filename), join(directory, filename))
    await migratePostgres(client, directory)
    await client.query(settingsSeed)
    await client.query(auditSeed)
    await copyFile('migrations/postgres/0009_settings_revision.sql', join(directory, '0009_settings_revision.sql'))
    expect(await migratePostgres(client, directory)).toEqual(['0009_settings_revision.sql'])
    expect((await client.query('SELECT id,revision FROM settings_state')).rows).toEqual([{ id: 1, revision: 'initial' }])
    expect((await client.query('SELECT key,value FROM settings')).rows).toEqual([{ key: 'maintenance', value: 'true' }])
    expect((await client.query('SELECT id,action FROM admin_audit')).rows).toEqual([{ id: 'old-audit', action: 'settings.update' }])
    await client.query("UPDATE settings_state SET revision='audit-new'")
    expect(await migratePostgres(client, directory)).toEqual([])
    expect((await client.query('SELECT revision FROM settings_state')).rows).toEqual([{ revision: 'audit-new' }])
  } finally {
    client.release()
    try { await h.close() } finally { await rm(directory, { recursive: true, force: true }) }
  }
})
