import { describe, expect, it } from 'vitest'
import { createD1UploadWriteStore } from '../../src/server/platform/database/d1-upload-write-store'
import type { UploadReserveCommand, UploadWriteStore } from '../../src/server/upload-write-store'
import { createBusinessHarness } from './business-harness'

const command: UploadReserveCommand = { id: 'upload',userId: 'owner',r2Key: 'uploads/owner/input',contentType: 'image/png',sizeBytes: 123,sha256: 'original-hash',createdAt: '2026-10-27' }
/** 独占真实SQLite/D1批次，账户余额保持默认零，不触碰媒体。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
  const store = createD1UploadWriteStore(h.d1!)
  return { ...h,store,rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM uploads ORDER BY id') }
}
/** 捕获真实batch/first驱动错误对象，包装只观测，不替代约束或回滚。 */
async function originalFailure(h: Awaited<ReturnType<typeof setup>>, action: (store: UploadWriteStore) => Promise<unknown>) {
  let original: unknown, stack: string | undefined
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const db = new Proxy(h.d1!,{ get(target,key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => { try { return await target.batch(statements) } catch (error) { capture(error); throw error } }
    if (key === 'prepare') return (sql: string) => {
      const wrap = (s: D1PreparedStatement): D1PreparedStatement => new Proxy(s,{ get(statement,k) {
        if (k === 'bind') return (...values: unknown[]) => wrap(statement.bind(...values))
        if (k === 'first') return async () => { try { return await statement.first() } catch (error) { capture(error); throw error } }
        const value = Reflect.get(statement,k); return typeof value === 'function' ? value.bind(statement) : value
      } })
      try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value
  } })
  const error: unknown = await action(createD1UploadWriteStore(db)).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(original); expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
}
describe('D1上传预约与激活', () => {
  it('完整可信元数据绑定pending，激活ready及重复激活成功且其它字段不变', async () => {
    const h = await setup()
    try {
      const input = { ...command,id: "up'); DROP TABLE users; --",r2Key: "key'中文",contentType: 'image/webp' }
      expect(await h.store.reserve(input)).toBe('reserved')
      const expected = { id: input.id,user_id: 'owner',r2_key: input.r2Key,content_type: 'image/webp',size_bytes: 123,created_at: command.createdAt,expired_at: null,sha256: command.sha256,write_state: 'pending' }
      expect(await h.rows()).toEqual([expected])
      for (let i=0;i<2;i++) expect(await h.store.activate({ id: input.id,userId: 'owner' })).toBe('ready')
      expect(await h.rows()).toEqual([{ ...expected,write_state: 'ready' }]); expect(await h.database.query('SELECT id FROM users')).toHaveLength(2)
    } finally { await h.close() }
  })
  it('reserve在同批次拒绝missing/banned/deleted账户，active才可写', async () => {
    const h = await setup()
    try {
      expect(await h.store.reserve({ ...command,userId: 'missing' })).toBe('account_disabled')
      for (const status of ['banned','deleted']) { await h.database.execute(`UPDATE users SET status='${status}' WHERE id='owner'`); expect(await h.store.reserve(command)).toBe('account_disabled') }
      expect(await h.rows()).toEqual([])
      await h.database.execute("UPDATE users SET status='active' WHERE id='owner'"); expect(await h.store.reserve(command)).toBe('reserved'); expect(await h.rows()).toHaveLength(1)
    } finally { await h.close() }
  })
  it('真实阻断预检绑定，reserve blocked零写，预检为false后新增阻断仍须原子拒绝', async () => {
    const h = await setup()
    try {
      expect(await h.store.isBlocked(command.sha256)).toBe(false)
      await h.database.execute("INSERT INTO blocked_media(sha256,created_at) VALUES ('original-hash','2026')")
      expect(await h.store.isBlocked(command.sha256)).toBe(true); expect(await h.store.isBlocked("original-hash' OR 1=1--")).toBe(false)
      expect(await h.store.reserve(command)).toBe('content_blocked'); expect(await h.rows()).toEqual([])
    } finally { await h.close() }
  })
  it('activate复核账户/owner/id/expired/hash，失败完整保留pending；ready也不能绕过封禁', async () => {
    const h = await setup()
    try {
      await h.store.reserve(command); const before = await h.rows(); expect(before).toHaveLength(1)
      for (const c of [{ id: 'missing',userId: 'owner' },{ id: command.id,userId: 'other' }]) expect(await h.store.activate(c)).toBe('invalid_upload')
      for (const status of ['banned','deleted']) { await h.database.execute(`UPDATE users SET status='${status}' WHERE id='owner'`); expect(await h.store.activate(command)).toBe('account_disabled') }
      await h.database.execute("UPDATE users SET status='active' WHERE id='owner'")
      await h.database.execute("UPDATE uploads SET expired_at='expired' WHERE id='upload'"); expect(await h.store.activate(command)).toBe('invalid_upload')
      await h.database.execute("UPDATE uploads SET expired_at=NULL WHERE id='upload'")
      await h.database.execute("INSERT INTO blocked_media(sha256,created_at) VALUES ('original-hash','2026')"); expect(await h.store.activate({ id: command.id,userId: 'other' })).toBe('invalid_upload'); expect(await h.store.activate({ id: 'missing',userId: 'missing' })).toBe('account_disabled'); expect(await h.store.activate(command)).toBe('content_blocked'); expect(await h.rows()).toEqual(before)
      await h.database.execute('DELETE FROM blocked_media'); expect(await h.store.activate(command)).toBe('ready')
      await h.database.execute("INSERT INTO blocked_media(sha256,created_at) VALUES ('original-hash','2026')"); expect(await h.store.activate(command)).toBe('content_blocked')
      expect(await h.rows()).toEqual(before.map(row => ({ ...row,write_state: 'ready' })))
    } finally { await h.close() }
  })
  it('批次开始前改变资格由批内复核发现，不靠批外预读授权；并发独立预约不互相覆盖', async () => {
    const h = await setup()
    try {
      let switched = false
      const wrapped = new Proxy(h.d1!,{ get(target,key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => { if (!switched) { switched = true; await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'") } return target.batch(statements) }
        const value = Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value
      } })
      expect(await createD1UploadWriteStore(wrapped).reserve(command)).toBe('account_disabled'); expect(await h.rows()).toEqual([])
      await h.database.execute("UPDATE users SET status='active' WHERE id='owner'")
      expect(await Promise.all(Array.from({ length: 8 },(_,i) => h.store.reserve({ ...command,id: `up${i}`,r2Key: `key${i}` })))).toEqual(Array(8).fill('reserved'))
      expect((await h.rows()).map(row => row.write_state)).toEqual(Array(8).fill('pending'))
    } finally { await h.close() }
  })
  it('重复reserve主键和其它UNIQUE保原对象，不默认为幂等成功', async () => {
    const h = await setup()
    try {
      await h.store.reserve(command); const before = await h.rows(); expect(before).toHaveLength(1)
      await originalFailure(h,store => store.reserve(command)); expect(await h.rows()).toEqual(before)
      await h.database.execute('CREATE UNIQUE INDEX upload_key_unique ON uploads(r2_key)')
      await originalFailure(h,store => store.reserve({ ...command,id: 'different' })); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  for (const operation of ['reserve','activate'] as const) for (const kind of ['check','unique'] as const) it(`${operation}尾部真实${kind}失败保原对象且全回滚，错误不能冒充blocked`, async () => {
    const h = await setup()
    try {
      if (operation === 'activate') { await h.store.reserve(command); expect(await h.rows()).toHaveLength(1) }
      if (kind === 'check') await h.database.execute('CREATE TABLE upload_guard(ok INTEGER CONSTRAINT upload_tail_check CHECK(ok=1))')
      else { await h.database.execute('CREATE TABLE upload_guard(ok INTEGER PRIMARY KEY)'); await h.database.execute('INSERT INTO upload_guard VALUES(0)') }
      await h.database.execute(`CREATE TRIGGER upload_reject AFTER ${operation === 'reserve' ? 'INSERT' : 'UPDATE'} ON uploads BEGIN INSERT INTO upload_guard(ok) VALUES(0); END`)
      const before = await h.rows(); await originalFailure(h,store => store[operation](command)); expect(await h.rows()).toEqual(before)
      await h.database.execute('DROP TRIGGER upload_reject'); expect(await h.store[operation](command)).toBe(operation === 'reserve' ? 'reserved' : 'ready')
    } finally { await h.close() }
  })
  for (const operation of ['reserve','activate','isBlocked'] as const) it(`${operation}真实依赖缺表原对象/stack，不兜底正常结果`, async () => {
    const h = await setup()
    try {
      if (operation === 'activate') { await h.store.reserve(command); expect(await h.rows()).toHaveLength(1) }
      const before = await h.rows(); await h.database.execute('ALTER TABLE blocked_media RENAME TO unavailable_blocked_media')
      await originalFailure(h,store => operation === 'isBlocked' ? store.isBlocked(command.sha256) : store[operation](command)); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
})
