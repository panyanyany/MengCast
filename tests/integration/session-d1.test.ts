import { expect, it } from 'vitest'
import type { SessionCreateCommand } from '../../src/server/accounts/session-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createBusinessHarness } from './business-harness'

const NOW = '2035-01-01T00:00:00.000Z'
const command: SessionCreateCommand = {
  id: 'sha256-token', userId: 'owner', expiresAt: '2035-02-01T00:00:00.000Z',
  createdAt: NOW, userAgent: 'Browser', ip: '192.0.2.1',
}

/** 真实迁移和 SQLite 执行资格写入，不替换账户查询或业务函数。 */
async function setup() {
  const h = await createBusinessHarness('d1')
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
  return { ...h, store: createD1SessionStore(h.d1!) }
}

it.each(['banned', 'deleted', 'missing'])('创建会话拒绝非有效账户：%s', async (status) => {
  const h = await setup()
  try {
    if (status !== 'missing') await h.database.execute('UPDATE users SET status=?', [status])
    await expect(h.store.create({ ...command, userId: status === 'missing' ? 'absent' : 'owner' }))
      .rejects.toMatchObject({ status: 403, code: 'account_disabled' })
    expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
  } finally { await h.close() }
})

it('有效账户保存具体会话字段，加载返回完整用户且不接受原始令牌', async () => {
  const h = await setup()
  try {
    await h.store.create(command)
    expect(await h.database.query('SELECT * FROM sessions')).toEqual([{
      id: command.id, user_id: command.userId, expires_at: command.expiresAt,
      created_at: NOW, user_agent: 'Browser', ip: '192.0.2.1',
    }])
    expect(await h.store.load(command.id, NOW)).toEqual(await h.database.first('SELECT * FROM users'))
    expect(await h.store.load('raw-token', NOW)).toBeNull()
    expect(await h.store.load('missing-hash', NOW)).toBeNull()
  } finally { await h.close() }
})

it.each([NOW, '2034-12-31T23:59:59.999Z'])('到期或早已过期的会话不加载：%s', async (expiresAt) => {
  const h = await setup()
  try {
    await h.store.create({ ...command, expiresAt, userAgent: null, ip: null })
    expect(await h.store.load(command.id, NOW)).toBeNull()
    expect(await h.database.first('SELECT user_agent,ip FROM sessions')).toEqual({ user_agent: null, ip: null })
  } finally { await h.close() }
})

it.each(['banned', 'deleted'])('既有会话在账户失效后不加载：%s', async (status) => {
  const h = await setup()
  try {
    await h.store.create(command)
    await h.database.execute('UPDATE users SET status=?', [status])
    expect(await h.store.load(command.id, NOW)).toBeNull()
  } finally { await h.close() }
})

it('撤销只删除指定哈希，不影响本账号和其它账号的会话，重复撤销安全', async () => {
  const h = await setup()
  try {
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com',?)", [NOW])
    await h.store.create(command)
    await h.store.create({ ...command, id: 'owner-other-session' })
    await h.store.create({ ...command, id: 'other-session', userId: 'other' })
    await h.store.revoke(command.id)
    await h.store.revoke(command.id)
    expect(await h.store.load(command.id, NOW)).toBeNull()
    expect(await h.database.query('SELECT id,user_id FROM sessions ORDER BY id')).toEqual([
      { id: 'other-session', user_id: 'other' }, { id: 'owner-other-session', user_id: 'owner' },
    ])
  } finally { await h.close() }
})

it('资格检查发生在实际写入语句中，准备后注销不能插入会话', async () => {
  const h = await setup()
  try {
    // 准备和绑定不等于执行；在真实 INSERT 执行前提交注销，再由同一语句复核资格。
    const observed = new Proxy(h.d1!, { get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql)
        return { bind(...args: unknown[]) {
          const bound = statement.bind(...args)
          return { async run() {
            await h.database.execute("UPDATE users SET status='deleted'")
            return bound.run()
          } }
        } }
      }
      return Reflect.get(target, key)
    } })
    await expect(createD1SessionStore(observed).create(command))
      .rejects.toMatchObject({ status: 403, code: 'account_disabled' })
    expect(await h.database.query('SELECT * FROM sessions')).toEqual([])
  } finally { await h.close() }
})

it.each(['unique', 'check'] as const)('未知数据库约束保留原异常与堆栈，不改已有会话：%s', async (kind) => {
  const h = await setup()
  let original: unknown
  try {
    await h.store.create(command)
    if (kind === 'check') {
      await h.database.execute('CREATE TABLE session_tail(ok INTEGER CONSTRAINT unknown_session_check CHECK(ok=1))')
      await h.database.execute(`CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN INSERT INTO session_tail VALUES(0); END`)
    }
    // 只观测真实驱动抛出的对象，数据库仍执行真实约束。
    const observed = new Proxy(h.d1!, { get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql)
        return { bind(...args: unknown[]) {
          const bound = statement.bind(...args)
          return { async run() {
            try { return await bound.run() } catch (error) { original = error; throw error }
          } }
        } }
      }
      return Reflect.get(target, key)
    } })
    const error = await createD1SessionStore(observed).create({ ...command, id: kind === 'unique' ? command.id : 'new-hash' })
      .catch((cause: unknown) => cause)
    expect(error).toBe(original)
    expect(error).toHaveProperty('message', expect.stringContaining(kind === 'unique' ? 'sessions.id' : 'unknown_session_check'))
    expect(error).toHaveProperty('stack', expect.any(String))
    expect(await h.database.query('SELECT id FROM sessions')).toEqual([{ id: command.id }])
  } finally { await h.close() }
})

it.each(['load', 'create', 'revoke'] as const)('连接故障原样上抛，不能伪装成匿名或成功：%s', async (operation) => {
  const h = await setup()
  try {
    const original = new Error('Session connection unavailable', { cause: new Error('Driver disconnected') })
    const disconnected = new Proxy(h.d1!, { get(target, key) {
      if (key === 'prepare') return () => { throw original }
      return Reflect.get(target, key)
    } })
    const store = createD1SessionStore(disconnected)
    const result = operation === 'load' ? store.load(command.id, NOW)
      : operation === 'create' ? store.create(command) : store.revoke(command.id)
    await expect(result).rejects.toBe(original)
    await expect(result).rejects.toHaveProperty('cause', original.cause)
  } finally { await h.close() }
})
