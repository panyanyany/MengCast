import { describe, expect, it } from 'vitest'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { lockMediaHashes, mediaHashLockKey } from '../../src/server/platform/database/media-hash-locks'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import type { UploadReserveCommand, UploadWriteStore } from '../../src/server/upload-write-store'
import { createBusinessHarness } from './business-harness'

const command: UploadReserveCommand = { id: 'upload',userId: 'owner',r2Key: 'uploads/owner/input',contentType: 'image/png',sizeBytes: 123,sha256: 'original-hash',createdAt: '2026-10-27' }
/** 真PG独立schema和连接；无媒体或财务副作用。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026'),('other','other@example.com','2026')")
  return { ...h,store: createPostgresUploadWriteStore(h.pool!),rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM uploads ORDER BY id') }
}
/** 只观测真实驱动query/release；原始异常保持同一对象与stack。 */
function observed(h: Awaited<ReturnType<typeof setup>>) {
  let original: unknown, stack: string | undefined, releases = 0
  const store = createPostgresUploadWriteStore({ async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client,{ get(target,key) {
      if (key === 'query') return async (sql: string,parameters?: unknown[]) => { try { return await target.query(sql,parameters) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } }
      if (key === 'release') return (discard?: boolean) => { releases++; target.release(discard) }
      const value = Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value
    } })
  } })
  return { store,error: () => ({ original,stack }),releases: () => releases }
}
/** 真实pg_blocking_pids验证指定两连接间的锁等待，非仅Promise尚未完成。 */
async function waitBlocked(h: Awaited<ReturnType<typeof setup>>, waiter: number,holder: number) {
  for (let i=0;i<100;i++) {
    if ((await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked',[holder,waiter])).rows[0].blocked) return
    await new Promise(resolve => setTimeout(resolve,10))
  }
  throw new Error('Expected real PostgreSQL lock wait')
}
async function expectOriginal(h: Awaited<ReturnType<typeof setup>>, action: (store: UploadWriteStore) => Promise<unknown>) {
  const o = observed(h), error: unknown = await action(o.store).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(o.error().original); expect((error as Error).stack).toBe(o.error().stack); expect(o.releases()).toBe(1)
  expect((await h.pool!.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }])
}
describe('PostgreSQL上传预约和激活', () => {
  it('可信字段全绑定pending，激活/重复激活ready不改其它字段，连接均释放', async () => {
    const h = await setup(), o = observed(h)
    try {
      const c = { ...command,id: "up'); DROP TABLE users; --",r2Key: "opaque'中文" }
      expect(await o.store.reserve(c)).toBe('reserved')
      const expected = { id: c.id,user_id: 'owner',r2_key: c.r2Key,content_type: 'image/png',size_bytes: 123,sha256: c.sha256,created_at: c.createdAt,expired_at: null,write_state: 'pending' }
      expect(await h.rows()).toEqual([expected])
      for (let i=0;i<2;i++) expect(await o.store.activate(c)).toBe('ready')
      expect(await h.rows()).toEqual([{ ...expected,write_state: 'ready' }]); expect(o.releases()).toBe(3)
      await h.database.execute("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at) VALUES ('legacy','owner','legacy-key','image/png',1,'2025')")
      expect(await o.store.activate({ id: 'legacy',userId: 'owner' })).toBe('ready'); expect(await h.database.first("SELECT sha256,write_state FROM uploads WHERE id='legacy'")).toEqual({ sha256: null,write_state: 'ready' }); expect(o.releases()).toBe(4)
    } finally { await h.close() }
  })
  it('账户优先/owner隐私/expired/hash阻断与普通预检，拒绝保持原pending', async () => {
    const h = await setup()
    try {
      expect(await h.store.isBlocked(command.sha256)).toBe(false); await h.store.reserve(command)
      await h.database.execute("INSERT INTO blocked_media(sha256,created_at) VALUES ('original-hash','2026')")
      expect(await h.store.isBlocked(command.sha256)).toBe(true); expect(await h.store.isBlocked("original-hash' OR 1=1--")).toBe(false)
      const before = await h.rows(); expect(before).toHaveLength(1)
      expect(await h.store.activate({ id: command.id,userId: 'other' })).toBe('invalid_upload'); expect(await h.store.activate({ id: 'missing',userId: 'owner' })).toBe('invalid_upload')
      expect(await h.store.activate(command)).toBe('content_blocked'); expect(await h.store.reserve({ ...command,id: 'blocked' })).toBe('content_blocked')
      for (const status of ['banned','deleted']) { await h.database.execute(`UPDATE users SET status='${status}' WHERE id='owner'`); expect(await h.store.reserve(command)).toBe('account_disabled'); expect(await h.store.activate(command)).toBe('account_disabled') }
      expect(await h.store.reserve({ ...command,userId: 'missing' })).toBe('account_disabled'); expect(await h.rows()).toEqual(before)
      await h.database.execute("UPDATE users SET status='active' WHERE id='owner'"); await h.database.execute("UPDATE uploads SET expired_at='expired' WHERE id='upload'")
      expect(await h.store.activate(command)).toBe('invalid_upload'); expect((await h.rows())[0]?.write_state).toBe('pending')
    } finally { await h.close() }
  })
  it('重复预约PK及其它UNIQUE保原对象/stack并释放连接，不当作幂等成功', async () => {
    const h = await setup()
    try {
      await h.store.reserve(command); const before = await h.rows(); expect(before).toHaveLength(1)
      await expectOriginal(h,store => store.reserve(command)); await h.database.execute('CREATE UNIQUE INDEX upload_key_unique ON uploads(r2_key)')
      await expectOriginal(h,store => store.reserve({ ...command,id: 'different' })); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  for (const operation of ['reserve','activate'] as const) for (const kind of ['check','unique'] as const) it(`${operation}真实尾${kind}全回滚且连接释放，未知约束不转业务拒绝`, async () => {
    const h = await setup()
    try {
      if (operation === 'activate') { await h.store.reserve(command); expect(await h.rows()).toHaveLength(1) }
      if (kind === 'check') await h.database.execute('CREATE TABLE upload_guard(ok INTEGER CONSTRAINT upload_tail_check CHECK(ok=1))')
      else { await h.database.execute('CREATE TABLE upload_guard(ok INTEGER PRIMARY KEY)'); await h.database.execute('INSERT INTO upload_guard VALUES(0)') }
      await h.database.execute('CREATE FUNCTION reject_upload() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO upload_guard(ok) VALUES(0); RETURN NEW; END $$')
      await h.database.execute(`CREATE TRIGGER reject_upload AFTER ${operation === 'reserve' ? 'INSERT' : 'UPDATE'} ON uploads FOR EACH ROW EXECUTE FUNCTION reject_upload()`)
      const before = await h.rows(); await expectOriginal(h,store => store[operation](command)); expect(await h.rows()).toEqual(before)
      await h.database.execute('DROP TRIGGER reject_upload ON uploads'); expect(await h.store[operation](command)).toBe(operation === 'reserve' ? 'reserved' : 'ready')
    } finally { await h.close() }
  })
  for (const operation of ['reserve','activate','isBlocked'] as const) it(`${operation}未知缺表错误保原对象/stack与连接释放`, async () => {
    const h = await setup()
    try {
      if (operation === 'activate') { await h.store.reserve(command); expect(await h.rows()).toHaveLength(1) }
      const before = await h.rows(); await h.database.execute('ALTER TABLE blocked_media RENAME TO unavailable_blocked')
      await expectOriginal(h,store => operation === 'isBlocked' ? store.isBlocked(command.sha256) : store[operation](command)); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  for (const operation of ['reserve','activate'] as const) for (const first of ['block','upload'] as const) it(`${operation}与阻断${first}先行：共用hash锁真实等待并按提交序列复核`, async () => {
    const h = await setup(), blocker = await h.pool!.connect(), worker = await h.pool!.connect()
    let task: Promise<unknown> | undefined, blockTask: Promise<void> | undefined, unblock: () => void = () => {}, committed = false, cleaning = false
    try {
      if (operation === 'activate') await h.store.reserve(command)
      const holder = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, waiter = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await blocker.query('BEGIN')
      if (first === 'block') {
        await lockMediaHashes(createPostgresDatabase(blocker),[command.sha256]); await blocker.query("INSERT INTO blocked_media(sha256,created_at) VALUES ($1,'2026')",[command.sha256])
        const store = createPostgresUploadWriteStore({ connect: async () => new Proxy(worker,{ get(target,key) { if (key === 'release') return () => {}; const v = Reflect.get(target,key); return typeof v === 'function' ? v.bind(target) : v } }) })
        task = store[operation](command); await waitBlocked(h,waiter,holder)
        await blocker.query('COMMIT'); committed = true; expect(await task).toBe('content_blocked')
        expect((await h.rows()).map(row => row.write_state)).toEqual(operation === 'reserve' ? [] : ['pending'])
      } else {
        let reached: () => void = () => {}; const atCommit = new Promise<void>(resolve => { reached = resolve }), gate = new Promise<void>(resolve => { unblock = resolve })
        const client = new Proxy(worker,{ get(target,key) {
          if (key === 'release') return () => {}
          if (key === 'query') return async (sql: string,parameters?: unknown[]) => { if (sql === 'COMMIT') { reached(); await gate } return target.query(sql,parameters) }
          const v = Reflect.get(target,key); return typeof v === 'function' ? v.bind(target) : v
        } })
        task = createPostgresUploadWriteStore({ connect: async () => client })[operation](command)
        await Promise.race([atCommit,task.then(() => { throw new Error('Transaction did not reach commit') })])
        blockTask = (async () => { await lockMediaHashes(createPostgresDatabase(blocker),[command.sha256]); if (cleaning) return; await blocker.query("INSERT INTO blocked_media(sha256,created_at) VALUES ($1,'2026')",[command.sha256]); await blocker.query('COMMIT'); committed = true })()
        await waitBlocked(h,holder,waiter); unblock(); expect(await task).toBe(operation === 'reserve' ? 'reserved' : 'ready'); await blockTask
        expect((await h.rows()).map(row => row.write_state)).toEqual([operation === 'reserve' ? 'pending' : 'ready'])
        expect(await h.store.activate(command)).toBe('content_blocked')
      }
      expect(mediaHashLockKey(command.sha256)).toBe('media-hash:original-hash')
    } finally {
      // 失败收尾先放行commit屏障并结束holder事务，避免先等仍被其阻塞的任务。
      cleaning = true; unblock(); if (!committed) await blocker.query('ROLLBACK')
      await task?.catch(() => {}); await blockTask?.catch(() => {}); blocker.release(); worker.release(); await h.close()
    }
  })
  for (const operation of ['reserve','activate'] as const) it(`${operation}等待账户锁后读取已提交banned状态而拒绝`, async () => {
    const h = await setup(), holder = await h.pool!.connect(), worker = await h.pool!.connect(); let task: Promise<unknown> | undefined
    try {
      if (operation === 'activate') await h.store.reserve(command)
      await holder.query('BEGIN'); await holder.query("UPDATE users SET status='banned' WHERE id='owner'")
      const a = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, b = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      task = createPostgresUploadWriteStore({ connect: async () => new Proxy(worker,{ get(target,key) { if (key === 'release') return () => {}; const v = Reflect.get(target,key); return typeof v === 'function' ? v.bind(target) : v } }) })[operation](command)
      await waitBlocked(h,b,a); await holder.query('COMMIT'); expect(await task).toBe('account_disabled')
      expect((await h.rows()).map(row => row.write_state)).toEqual(operation === 'reserve' ? [] : ['pending'])
    } finally { await holder.query('ROLLBACK'); await task?.catch(() => {}); holder.release(); worker.release(); await h.close() }
  })
  for (const change of ['expired','hash'] as const) it(`activate等待上传行锁后新语句发现${change}变化，不错误激活`, async () => {
    const h = await setup(), holder = await h.pool!.connect(), worker = await h.pool!.connect(); let task: Promise<unknown> | undefined
    try {
      await h.store.reserve(command); expect(await h.rows()).toHaveLength(1)
      await holder.query('BEGIN'); await holder.query('SELECT id FROM uploads WHERE id=$1 FOR UPDATE',[command.id])
      const a = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, b = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      task = createPostgresUploadWriteStore({ connect: async () => new Proxy(worker,{ get(target,key) { if (key === 'release') return () => {}; const v = Reflect.get(target,key); return typeof v === 'function' ? v.bind(target) : v } }) }).activate(command).catch(error => error)
      await waitBlocked(h,b,a); await holder.query(change === 'expired' ? "UPDATE uploads SET expired_at='expired' WHERE id='upload'" : "UPDATE uploads SET sha256='changed-hash' WHERE id='upload'")
      await holder.query('COMMIT'); const result = await task
      if (change === 'expired') expect(result).toBe('invalid_upload'); else expect(result).toBeInstanceOf(Error)
      expect((await h.rows())[0]?.write_state).toBe('pending')
    } finally { await holder.query('ROLLBACK'); await task?.catch(() => {}); holder.release(); worker.release(); await h.close() }
  })
})
