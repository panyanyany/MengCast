import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

/** 单独执行已发布表结构再迁移，不能只测一个新空表而漏掉既有责任。 */
function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync('migrations/0032_generation_scene_files.sql', 'utf8'))
  db.prepare(`INSERT INTO generation_scene_files(generation_id,file_plan_id,user_id,scene_plan_id,scene_request_id,
    auth_identity,files_key,file_name,media_type,byte_length,sha256,raw_body,created_at,updated_at)
    VALUES('g','file-plan','owner','scene-plan','scene-request','identity','files-key','scene.png','image/png',1,?,'{}','2035','2035')`)
    .run('a'.repeat(64))
  const prior = db.prepare('SELECT * FROM generation_scene_files').get()
  db.exec('BEGIN')
  try { db.exec(readFileSync('migrations/0034_scene_file_timestamp_check.sql', 'utf8')); db.exec('COMMIT') }
  catch (error) { db.exec('ROLLBACK'); db.close(); throw error }
  return { db, prior }
}
it('Files新迁移逐字段保留责任、唯一键及ready时间检查', () => {
  const { db, prior } = fixture()
  try {
    expect(db.prepare('SELECT * FROM generation_scene_files').get()).toEqual(prior)
    expect(() => db.exec(`INSERT INTO generation_scene_files SELECT * FROM generation_scene_files`)).toThrow(/UNIQUE/)
    db.prepare(`UPDATE generation_scene_files SET phase='ready',claim_token='claim',file_id='remote',
      remote_expires_at=?,ready_checked_at=? WHERE generation_id='g'`)
      .run('2035-06-01T01:02:03.004Z', '2035-06-01T00:02:03.004Z')
    expect(db.prepare('SELECT phase FROM generation_scene_files').get()).toEqual({ phase: 'ready' })
  } finally { db.close() }
})
it('格式矩阵禁止非数字、缺位、错分隔符和非递增expiry，不扩大旧语义', () => {
  const { db } = fixture()
  try {
    db.exec("UPDATE generation_scene_files SET phase='registered',claim_token='claim',file_id='remote'")
    const values = ['abcd-06-01T01:02:03.004Z', '2035-xx-01T01:02:03.004Z', '2035-06-01Taa:02:03.004Z',
      '2035-06-01T01:02:03.xyzZ', '2035/06/01T01:02:03.004Z', '2035-06-01 01:02:03.004Z',
      '2035-06-01T01:02:03.004z', '2035-06-01T01:02:03.004Zx', '2035-6-01T01:02:03.004Z',
      '2035-06-01T01:02:03.00-Z', '2035-06-01T01:02:03.004']
    for (const value of values) {
      expect(() => db.prepare('UPDATE generation_scene_files SET remote_expires_at=?').run(value), value).toThrow(/scene_file_expiry_check/)
      expect(() => db.prepare(`UPDATE generation_scene_files SET phase='ready',remote_expires_at='2036-01-01T00:00:00.000Z',ready_checked_at=?`).run(value), value)
        .toThrow(/scene_file_ready_check/)
    }
    expect(() => db.exec(`UPDATE generation_scene_files SET phase='ready',remote_expires_at='2035-01-01T00:00:00.000Z',
      ready_checked_at='2035-01-01T00:00:00.000Z'`)).toThrow(/scene_file_ready_check/)
  } finally { db.close() }
})
