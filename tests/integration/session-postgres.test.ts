import { expect, it } from 'vitest'
import type { Pool } from 'pg'
import type { SessionCreateCommand } from '../../src/server/accounts/session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createBusinessHarness } from './business-harness'

const now = '2035-01-01T00:00:00.000Z'
const command: SessionCreateCommand = {
  id: 'sha256-token', userId: 'u', expiresAt: '2035-02-01T00:00:00.000Z',
  createdAt: now, userAgent: 'Browser', ip: '192.0.2.1',
}

/** 独立真实 schema，保留原生连接能力用于注销与会话竞争。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.pool!.query("INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com',$1),('other','other@example.com',$1)", [now])
  return { ...h, store: createPostgresSessionStore(h.pool!) }
}

it('创建保存哈希与具体字段，加载返回完整用户且不接受原始令牌', async () => {
  const h = await setup()
  try {
    await h.store.create(command)
    expect((await h.pool!.query('SELECT * FROM sessions')).rows).toEqual([{
      id: command.id, user_id: 'u', expires_at: command.expiresAt, created_at: now,
      user_agent: 'Browser', ip: '192.0.2.1',
    }])
    expect(await h.store.load(command.id, now)).toEqual(await h.database.first("SELECT * FROM users WHERE id='u'"))
    expect(await h.store.load('raw-token', now)).toBeNull()
    expect(await h.store.load('missing-hash', now)).toBeNull()
  } finally { await h.close() }
})

it.each(['banned', 'deleted', 'missing'])('非有效账户创建返回 403：%s', async (status) => {
  const h = await setup()
  try {
    if (status !== 'missing') await h.pool!.query("UPDATE users SET status=$1 WHERE id='u'", [status])
    await expect(h.store.create({ ...command, userId: status === 'missing' ? 'absent' : 'u' }))
      .rejects.toMatchObject({ status: 403, code: 'account_disabled' })
    expect((await h.pool!.query('SELECT * FROM sessions')).rows).toEqual([])
  } finally { await h.close() }
})

it.each([now, '2034-12-31T23:59:59.999Z', '2035-01-01T00:00:00.001Z'])('严格过期边界：%s', async (expiresAt) => {
  const h = await setup()
  try {
    await h.store.create({ ...command, expiresAt, userAgent: null, ip: null })
    const user = await h.store.load(command.id, now)
    expect(Boolean(user)).toBe(expiresAt > now)
    expect((await h.pool!.query('SELECT user_agent,ip FROM sessions')).rows).toEqual([{ user_agent: null, ip: null }])
  } finally { await h.close() }
})

it.each(['banned', 'deleted'])('既有会话在账户失效后不加载：%s', async (status) => {
  const h = await setup()
  try {
    await h.store.create(command)
    await h.pool!.query("UPDATE users SET status=$1 WHERE id='u'", [status])
    expect(await h.store.load(command.id, now)).toBeNull()
  } finally { await h.close() }
})

it('只撤销指定哈希，保留本账号其它会话及其它账户，重复撤销安全', async () => {
  const h = await setup()
  try {
    await h.store.create(command)
    await h.store.create({ ...command, id: 'another' })
    await h.store.create({ ...command, id: 'other-session', userId: 'other' })
    await h.store.revoke(command.id)
    await h.store.revoke(command.id)
    expect(await h.store.load(command.id, now)).toBeNull()
    expect((await h.pool!.query('SELECT id,user_id FROM sessions ORDER BY id')).rows)
      .toEqual([{ id: 'another', user_id: 'u' }, { id: 'other-session', user_id: 'other' }])
  } finally { await h.close() }
})

/** 通过实际后端阻塞关系定位窗口，不用固定延迟猜测会话执行进度。 */
async function blocked(pool: Pool, pid: number, pending: Promise<unknown>) {
  let stop = false
  const observe = (async () => {
    const deadline = Date.now() + 3000
    while (!stop && Date.now() < deadline) {
      if ((await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('未观察到真实锁等待')
  })()
  try { await Promise.race([observe, pending.then(() => { throw new Error('请求未等待锁便已结束') })]) }
  finally { stop = true }
}

it.each(['deleted', 'removed'])('等待账户锁期间注销先提交，不得新增会话：%s', async (mode) => {
  const h = await setup()
  const holder = await h.pool!.connect()
  let pending: Promise<unknown> | undefined
  try {
    await h.store.create(command)
    await holder.query('BEGIN')
    await holder.query("SELECT id FROM users WHERE id='u' FOR UPDATE")
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = h.store.create({ ...command, id: 'late' }).catch((error: unknown) => error)
    await blocked(h.pool!, pid, pending)
    if (mode === 'deleted') {
      await holder.query("UPDATE users SET status='deleted' WHERE id='u'")
      await holder.query("DELETE FROM sessions WHERE user_id='u'")
    } else await holder.query("DELETE FROM users WHERE id='u'")
    await holder.query('COMMIT')
    expect(await pending).toMatchObject({ status: 403, code: 'account_disabled' })
    expect((await h.pool!.query('SELECT * FROM sessions')).rows).toEqual([])
  } finally {
    await holder.query('ROLLBACK')
    holder.release()
    await pending
    await h.close()
  }
})

it('会话先提交后真实原生注销撤销全部本账户会话，保留他人', async () => {
  const h = await setup()
  try {
    await h.store.create(command)
    await h.store.create({ ...command, id: 'other-session', userId: 'other' })
    const deletion = createPostgresAccountDeletionStore(h.pool!)
    const expected = await deletion.preflight('u')
    await deletion.commit({ expected, emailHash: 'deleted-email-hash', now })
    expect(await h.store.load(command.id, now)).toBeNull()
    expect((await h.pool!.query('SELECT id,user_id FROM sessions')).rows).toEqual([{ id: 'other-session', user_id: 'other' }])
    await expect(h.store.create({ ...command, id: 'after-deletion' })).rejects.toMatchObject({ status: 403, code: 'account_disabled' })
  } finally { await h.close() }
})

/** 仅包装真实驱动以观测原始错误对象，SQL 和事务仍由 PG 执行。 */
function observedPool(pool: Pool) {
  let original: unknown
  let stack: string | undefined
  const capture = (error: unknown) => {
    original = error
    stack = error instanceof Error ? error.stack : undefined
  }
  const observed = new Proxy(pool, { get(target, key) {
    if (key === 'connect') return async () => {
      let client
      try { client = await target.connect() } catch (error) { capture(error); throw error }
      return new Proxy(client, { get(connection, property) {
        const value = Reflect.get(connection, property)
        if (property === 'query') return async (...args: unknown[]) => {
          try { return await Reflect.apply(value, connection, args) } catch (error) { capture(error); throw error }
        }
        return typeof value === 'function' ? value.bind(connection) : value
      } })
    }
    const value = Reflect.get(target, key)
    if (key === 'query') return async (...args: unknown[]) => {
      try { return await Reflect.apply(value, target, args) } catch (error) { capture(error); throw error }
    }
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { store: createPostgresSessionStore(observed), error: () => original, stack: () => stack }
}

it.each(['check', 'unique'])('未知%s保留原驱动对象及堆栈，不误分类账户状态', async (kind) => {
  const h = await setup()
  const observed = observedPool(h.pool!)
  try {
    if (kind === 'check') await h.pool!.query("ALTER TABLE sessions ADD CONSTRAINT unknown_agent CHECK(user_agent<>'Browser')")
    else await h.store.create(command)
    const before = (await h.pool!.query('SELECT * FROM sessions')).rows
    const error = await observed.store.create(command).catch((failure: unknown) => failure)
    expect(error).toBe(observed.error())
    expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: kind === 'check' ? 'unknown_agent' : 'sessions_pkey', stack: observed.stack() })
    expect((await h.pool!.query('SELECT * FROM sessions')).rows).toEqual(before)
  } finally { await h.close() }
})

it('真实连接池关闭故障原样上抛，不转为账户不可用', async () => {
  const h = await setup()
  const observed = observedPool(h.pool!)
  try {
    await h.close()
    const error = await observed.store.create(command).catch((failure: unknown) => failure)
    expect(error).toBe(observed.error())
    expect(error).toMatchObject({ stack: observed.stack() })
  } finally { await h.close() }
})
