import type { Pool, PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPostgresAdminUserMutationStore } from '../../src/server/platform/database/postgres-admin-user-mutation-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { ApiError } from '../../src/server/util'

const command = { adminUserId: 'admin', targetUserId: 'target', now: '2027-01-01' }
/** 每例真实迁移后建立独立PostgreSQL数据库；会话通过现有资格检查入口写入。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  for (const id of ['admin', 'target', 'other', 'deleted']) await h.database.execute(
    'INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)', [id, `${id}@example.com`, '2026'])
  const sessions = createPostgresSessionStore(h.pool!)
  for (const [id, userId] of [['a', 'target'], ['b', 'target'], ['c', 'other'], ['d', 'deleted']]) await sessions.create({
    id, userId, expiresAt: '2028', createdAt: '2026', userAgent: null, ip: null,
  })
  // 历史会话仍在表中，注销目标的管理请求也不能删除它。
  await h.database.execute("UPDATE users SET status='deleted' WHERE id='deleted'")
  return { ...h, sessions, store: createPostgresAdminUserMutationStore(h.pool!) }
}
/** 完整读取相关表，约束异常时比较所有用户、会话和审计行。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  return Promise.all(['users', 'sessions', 'admin_audit'].map((table) => h.database.query(`SELECT * FROM ${table} ORDER BY id`)))
}

describe('PostgreSQL后台用户状态和角色原子修改', () => {
  it('封禁撤销全部目标会话，同状态重放仍新增审计；解封保留其他会话', async () => {
    const h = await setup()
    try {
      await h.store.setStatus({ ...command, status: 'banned' })
      expect(await h.database.first("SELECT status FROM users WHERE id='target'")).toEqual({ status: 'banned' })
      expect(await h.database.query('SELECT id FROM sessions ORDER BY id')).toEqual([{ id: 'c' }, { id: 'd' }])
      expect(await h.sessions.load('a', '2027')).toBeNull()
      await h.store.setStatus({ ...command, status: 'banned' })
      await h.store.setStatus({ ...command, status: 'active' })
      expect(await h.database.first("SELECT status FROM users WHERE id='target'")).toEqual({ status: 'active' })
      expect(await h.database.query('SELECT id FROM sessions ORDER BY id')).toEqual([{ id: 'c' }, { id: 'd' }])
      const audits = await h.database.query<{ id: string; action: string; admin_user_id: string; target_type: string; target_id: string; detail: null; created_at: string }>('SELECT * FROM admin_audit')
      expect(new Set(audits.map((row) => row.id)).size).toBe(3)
      expect(audits.map((row) => row.action).sort()).toEqual(['user.ban', 'user.ban', 'user.unban'])
      for (const row of audits) expect(row).toMatchObject({ admin_user_id: 'admin', target_type: 'user', target_id: 'target', detail: null, created_at: command.now })
    } finally { await h.close() }
  })
  it('active重复动作保留会话；角色变化会话不删且load重读最新role，每次请求都审计', async () => {
    const h = await setup()
    try {
      await h.store.setStatus({ ...command, status: 'active' })
      await h.store.setRole({ ...command, role: 'admin' })
      expect(await h.sessions.load('a', '2027')).toMatchObject({ id: 'target', role: 'admin' })
      await h.store.setRole({ ...command, role: 'admin' })
      await h.store.setRole({ ...command, role: 'user' })
      expect(await h.sessions.load('b', '2027')).toMatchObject({ id: 'target', role: 'user' })
      expect(await h.database.query('SELECT id FROM sessions ORDER BY id')).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }])
      const audits = await h.database.query<{ action: string; detail: string | null }>('SELECT action,detail FROM admin_audit')
      expect(audits.filter((row) => row.action === 'user.unban')).toHaveLength(1)
      expect(audits.filter((row) => row.action === 'user.role').map((row) => row.detail).sort()).toEqual(['{"role":"admin"}', '{"role":"admin"}', '{"role":"user"}'])
    } finally { await h.close() }
  })
  for (const targetUserId of ['missing', 'deleted', "target' OR 1=1 --"]) for (const action of ['status', 'role'] as const)
    it(`${action}: ${targetUserId}返回404且全部相关行不变`, async () => {
      const h = await setup()
      try {
        const before = await snapshot(h)
        const c = { ...command, targetUserId }
        const error = await (action === 'status' ? h.store.setStatus({ ...c, status: 'banned' }) : h.store.setRole({ ...c, role: 'admin' })).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(ApiError)
        expect(error).toMatchObject({ status: 404, code: 'not_found' })
        expect(await snapshot(h)).toEqual(before)
      } finally { await h.close() }
    })
  for (const kind of ['check', 'unique'] as const) for (const action of ['status', 'role'] as const)
    it(`${action}: 尾审计真实${kind}失败保留原对象stack并整体回滚`, async () => {
      const h = await setup()
      try {
        if (kind === 'check') {
          await h.database.execute('CREATE TABLE audit_guard(ok INTEGER CONSTRAINT mutation_tail_check CHECK(ok=1))')
          await h.database.execute(`CREATE FUNCTION audit_tail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN INSERT INTO audit_guard VALUES (0); RETURN NEW; END $$`)
          await h.database.execute('CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit FOR EACH ROW EXECUTE FUNCTION audit_tail()')
        } else {
          await h.database.execute("CREATE UNIQUE INDEX mutation_tail_unique ON admin_audit(target_id)")
          await h.database.execute("INSERT INTO admin_audit VALUES ('existing','admin','old','user','target',NULL,'2026')")
        }
        const before = await snapshot(h)
        let original: unknown
        const observed = new Proxy(h.pool!, { get(target, key) {
          if (key === 'connect') return async () => {
            const client = await target.connect()
            return new Proxy(client, { get(connection, property) {
              if (property === 'query') return async (sql: string, parameters?: unknown[]) => {
                try { return await connection.query(sql, parameters) } catch (error) { original = error; throw error }
              }
              const value = Reflect.get(connection, property)
              return typeof value === 'function' ? value.bind(connection) : value
            } })
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
        const store = createPostgresAdminUserMutationStore(observed)
        const error = await (action === 'status' ? store.setStatus({ ...command, status: 'banned' }) : store.setRole({ ...command, role: 'admin' })).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original)
        expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: kind === 'check' ? 'mutation_tail_check' : 'mutation_tail_unique' })
        expect((error as Error).stack).toBeTruthy()
        expect(await snapshot(h)).toEqual(before)
        expect((await h.pool!.query('SELECT 1 AS healthy')).rows).toEqual([{ healthy: 1 }])
        expect(h.pool!.idleCount).toBe(h.pool!.totalCount)
      } finally { await h.close() }
    })
})

/** 只以真实后端阻塞关系定位并发窗口，失败请求也必须完整收尾。 */
async function waitBlocked(pool: Pool, pid: number, pending: Promise<unknown>) {
  let stop = false
  const observing = (async () => {
    const deadline = Date.now() + 3000
    while (!stop && Date.now() < deadline) {
      const result = await pool.query('SELECT pg_blocking_pids($1) AS blockers', [pid])
      if (result.rows[0].blockers.length > 0) return result.rows[0].blockers as number[]
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('未观察到真实用户行锁等待')
  })()
  try { return await Promise.race([observing, pending.then(() => { throw new Error('请求未等待锁便结束') })]) }
  finally { stop = true }
}

for (const first of ['create', 'ban'] as const) it(`真实用户行锁队列：${first}先，最终封禁且无目标会话`, async () => {
  const h = await setup()
  const holder = await h.pool!.connect()
  const creator = await h.pool!.connect(), banner = await h.pool!.connect()
  let create: Promise<unknown> | undefined, ban: Promise<unknown> | undefined
  // 预留真实连接由测试负责释放，stub未取连接或提前失败时也不会泄漏。
  const pinned = (client: PoolClient) => new Proxy(client, { get(target, key) {
    if (key === 'release') return () => {}
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  try {
    const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const createPid = (await creator.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const banPid = (await banner.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    await holder.query('BEGIN')
    await holder.query("SELECT id FROM users WHERE id='target' FOR UPDATE")
    const startCreate = () => {
      return createPostgresSessionStore({ connect: async () => pinned(creator), query: h.pool!.query.bind(h.pool!) }).create({
        id: 'late', userId: 'target', expiresAt: '2028', createdAt: '2027', userAgent: null, ip: null,
      }).catch((error: unknown) => error)
    }
    const startBan = () => {
      return createPostgresAdminUserMutationStore({ connect: async () => pinned(banner) }).setStatus({ ...command, status: 'banned' }).catch((error: unknown) => error)
    }
    if (first === 'create') {
      create = startCreate()
      expect(await waitBlocked(h.pool!, createPid, create)).toContain(holderPid)
      ban = startBan()
      expect((await waitBlocked(h.pool!, banPid, ban)).length).toBeGreaterThan(0)
    } else {
      ban = startBan()
      expect(await waitBlocked(h.pool!, banPid, ban)).toContain(holderPid)
      create = startCreate()
      expect((await waitBlocked(h.pool!, createPid, create)).length).toBeGreaterThan(0)
    }
    await holder.query('COMMIT')
    expect(await ban).toBeUndefined()
    if (first === 'create') expect(await create).toBeUndefined()
    else expect(await create).toMatchObject({ status: 403, code: 'account_disabled' })
    expect(await h.database.first("SELECT status FROM users WHERE id='target'")).toEqual({ status: 'banned' })
    expect(await h.database.query('SELECT id FROM sessions ORDER BY id')).toEqual([{ id: 'c' }, { id: 'd' }])
    expect(await h.database.query('SELECT action,target_id FROM admin_audit')).toEqual([{ action: 'user.ban', target_id: 'target' }])
  } finally {
    await holder.query('ROLLBACK'); holder.release()
    await Promise.all([create, ban])
    creator.release(); banner.release()
    await h.close()
  }
})
