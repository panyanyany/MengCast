import { expect, it, vi } from 'vitest'
import { verifyCleanupRefund, type CleanupRefundDependencies } from '../../src/server/cleanup-refund'
import { createD1CleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { setupCleanupRefundFixture, refundCleanupFixture, deleteCleanupFixture, deleteCleanupAccount } from './cleanup-refund-service-contract'
import { missingRefundSnapshot } from './missing-generation-refund-contract'

type Fixture = Awaited<ReturnType<typeof setupCleanupRefundFixture>>
type Snapshot = Awaited<ReturnType<typeof missingRefundSnapshot>>
const now = '2035-01-03T00:00:00.000Z'
const command = { generationId: 'source', code: 'content_removed', message: 'Removed after a takedown request', now }

/** D1回收使用当前Date而非command.now；仅控制日期，不替换任何数据库结果或计时器。 */
async function deleteAccount(f: Fixture) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  try { await deleteCleanupAccount(f.h) } finally { vi.useRealTimers() }
}

/** 仅在真实first/batch开始前或完成后执行交错，不拆batch、不替换原行/布尔或异常。 */
function observed(f: Fixture, at: string, change: () => Promise<void>, renamedLedger = false) {
  const steps: string[] = [], failures: boolean[] = []
  let changed = false, afterChange: Snapshot | undefined
  let driverError: unknown, driverStack: string | undefined, dependencyError: unknown
  /** 一次边界只插入一次已await的真实原生动作，再保存其实际提交快照。 */
  async function event(step: string) {
    steps.push(step)
    if (step !== at || changed) return
    changed = true
    await change()
    steps.push('interleave.committed')
    afterChange = await missingRefundSnapshot(f.h, renamedLedger)
  }
  /** 真实驱动错误先观察对象与堆栈，再抛同一对象；回调不位于SQLite开放事务内。 */
  async function call<T>(label: string, work: () => Promise<T>) {
    await event(`${label}.before`)
    let result: T
    try { result = await work() } catch (error) {
      driverError = error
      driverStack = error instanceof Error ? error.stack : undefined
      steps.push(`${label}.error`)
      throw error
    }
    await event(`${label}.after`)
    return result
  }
  /** 不检查或改写SQL；identity、failure、history各自独立编号定位实际边界。 */
  function database(role: string) {
    let first = 0, batch = 0
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(target, key) {
      if (key === 'bind') return (...values: Parameters<D1PreparedStatement['bind']>) => wrap(target.bind(...values))
      if (key === 'first') return (...values: Parameters<D1PreparedStatement['first']>) =>
        call(`${role}.first.${++first}`, () => target.first(...values))
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    return new Proxy(f.h.d1!, { get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql))
      if (key === 'batch') return (statements: D1PreparedStatement[]) =>
        call(`${role}.batch.${++batch}`, () => target.batch(statements))
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }
  const failure = createD1GenerationFailureStore(database('failure'))
  const history = createD1GenerationFailureStore(database('history'))
  /** 领域证明错误也在原生能力出口观察，防止服务重包装或见deleted吞错。 */
  async function dependency<T>(work: () => Promise<T>) {
    try { return await work() } catch (error) {
      dependencyError = error
      throw error
    }
  }
  const deps: CleanupRefundDependencies = {
    identity: createD1CleanupRefundIdentityStore(database('identity')),
    failure: { async fail(c) {
      const result = await dependency(() => failure.fail(c))
      failures.push(result)
      return result
    } },
    history: { assertMissingRefund: c => dependency(() => history.assertMissingRefund(c)) },
  }
  return {
    verify: () => verifyCleanupRefund(deps, f.target, now),
    steps, failures, afterChange: () => afterChange,
    driverError: () => driverError, driverStack: () => driverStack, dependencyError: () => dependencyError,
    assertOrder() {
      expect(changed).toBe(true)
      expect(steps.indexOf('interleave.committed')).toBeGreaterThan(steps.indexOf(at))
    },
  }
}

/** 始终使用真实持久capture目标；准备缺行必须先真退款，再沿用户终态DELETE。 */
async function fixture(missing = false) {
  const f = await setupCleanupRefundFixture('d1')
  try {
    await f.h.database.execute("UPDATE users SET name='本人',avatar_url='avatar',google_sub='owner-google' WHERE id='owner'")
    await f.h.database.execute(`INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES
      ('owner-session','owner','2099','2035'),('owner-second','owner','2099','2035'),('other-session','other','2099','2035')`)
    await f.h.database.execute(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,user_id,next_attempt_at,created_at) VALUES
      ('owner-mail','owner-mail','generation_failed','owner@example.com','owner','2035','2035'),
      ('other-mail','other-mail','generation_failed','other@example.com','other','2035','2035')`)
    await f.h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,
      credits_per_month,amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
      VALUES ('subscription','owner','mock','remote','plan','month',10,100,'USD','active',1,'2035','2035')`)
    if (missing) {
      await refundCleanupFixture(f.h, f.target)
      await deleteCleanupFixture(f.h, f.target)
    }
    return f
  } catch (error) {
    await f.h.close()
    throw error
  }
}

/** 真实退款的唯一允许差异；稳定业务键只对应一笔流水，原分配全保留。 */
function refunded(before: Snapshot, message = command.message): Snapshot {
  return { ...before,
    users: before.users.map(row => row.id === 'owner' ? { ...row, credits: Number(row.credits) + 10 } : row),
    generations: before.generations.map(row => row.id === 'source' ? { ...row, status: 'failed', refunded: 1,
      error_code: command.code, error_message: message, completed_at: now, updated_at: now } : row),
    credit_grants: before.credit_grants.map(row => row.user_id === 'owner' ? { ...row, remaining: Number(row.remaining) + 10 } : row),
    credit_ledger: [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: 'owner', delta: 10,
      reason: 'generation_refund', ref_id: 'source', idempotency_key: 'generation_refund:source', note: command.code, created_at: now }],
  }
}

/** 注销只回收当时真实剩余；匿名化、墓碑、会话及邮件删除与其他表精确对照。 */
function deleted(before: Snapshot): Snapshot {
  const grants = before.credit_grants.filter(row => row.user_id === 'owner' && Number(row.remaining) > 0)
  const balance = grants.reduce((sum, row) => sum + Number(row.remaining), 0)
  return { ...before,
    users: before.users.map(row => row.id === 'owner' ? { ...row, credits: 0, email: 'deleted+owner@deleted.invalid',
      name: null, avatar_url: null, google_sub: null, status: 'deleted' } : row),
    generations: before.generations.filter(row => row.user_id !== 'owner'),
    uploads: before.uploads.filter(row => row.user_id !== 'owner'),
    sessions: before.sessions.filter(row => row.user_id !== 'owner'),
    email_outbox: before.email_outbox.filter(row => row.user_id !== 'owner'),
    credit_grants: before.credit_grants.map(row => row.user_id === 'owner' ? { ...row, remaining: 0 } : row),
    credit_ledger: [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: 'owner', delta: -balance,
      reason: 'account_deleted', ref_id: null, idempotency_key: 'account_deleted:owner', note: null, created_at: now }],
    credit_allocations: [...before.credit_allocations, ...grants.map(row => ({ ledger_key: 'account_deleted:owner', grant_id: row.id, amount: row.remaining }))],
    deleted_accounts: [{ email_hash: 'fixture-cleanup-owner', deleted_at: now }],
  }
}

/** 全部业务行精确比较，随机流水只宽容ID格式；每个账户三账仍相等。 */
async function assertSnapshot(f: Fixture, expected: Snapshot) {
  const actual = await missingRefundSnapshot(f.h)
  for (const snapshot of [actual, expected]) {
    snapshot.credit_ledger.sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key)))
    snapshot.credit_allocations.sort((a, b) => String(a.ledger_key).localeCompare(String(b.ledger_key)) || String(a.grant_id).localeCompare(String(b.grant_id)))
  }
  expect(actual).toEqual(expected)
  for (const user of actual.users) {
    expect(actual.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
    expect(actual.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
  }
}

/** 成功或明确失败后重试都必须只读，不再次入账或改变举报/目标/通知。 */
async function repeat(f: Fixture, run: () => Promise<unknown>, result: string, expected: Snapshot) {
  expect(await run()).toBe(result)
  await assertSnapshot(f, expected)
  expect(await run()).toBe(result)
  await assertSnapshot(f, expected)
}

for (const at of ['identity.first.1.before', 'identity.first.1.after', 'failure.batch.1.before']) {
  it(`原子注销在${at}提交：批前guard不能吞错，重试只返回明确注销结果`, async () => {
    const f = await fixture()
    try {
      const before = await missingRefundSnapshot(f.h)
      const observation = observed(f, at, () => deleteAccount(f))
      if (at === 'failure.batch.1.before') {
        const error: unknown = await observation.verify().catch((error: unknown) => error)
        expect(error).toBe(observation.driverError())
        expect(error).toBe(observation.dependencyError())
        expect(error).toHaveProperty('message', expect.stringContaining('generation_failure_snapshot_guard'))
        expect(error instanceof Error ? error.stack : undefined).toBe(observation.driverStack())
        expect(observation.driverStack()).toBeTruthy()
      } else expect(await observation.verify()).toBe('account_deleted')
      observation.assertOrder()
      await assertSnapshot(f, deleted(before))
      expect(await missingRefundSnapshot(f.h)).toEqual(observation.afterChange())
      await repeat(f, observation.verify, 'account_deleted', deleted(before))
    } finally { await f.h.close() }
  }, 30_000)
}

for (const at of ['identity.first.1.after', 'failure.batch.1.before']) {
  it(`另一原生退款在${at}提交：批内精确竞争仅凭完整proof恢复且稳定键一笔`, async () => {
    const f = await fixture()
    try {
      const before = await missingRefundSnapshot(f.h)
      const observation = observed(f, at, async () => {
        expect(await refundCleanupFixture(f.h, f.target)).toBe(true)
      })
      expect(await observation.verify()).toBe('refunded')
      observation.assertOrder()
      expect(observation.failures).toEqual([false])
      if (at === 'failure.batch.1.before') {
        expect(observation.driverError()).toHaveProperty('message', expect.stringContaining('generation_failure_snapshot_guard'))
        expect(observation.steps).toContain('failure.batch.2.after')
      }
      await assertSnapshot(f, refunded(before, 'Removed'))
      await repeat(f, observation.verify, 'refunded', refunded(before, 'Removed'))
    } finally { await f.h.close() }
  }, 30_000)
}

for (const at of ['identity.first.1.after', 'identity.first.2.before', 'failure.batch.1.before']) {
  it(`真实退款及终态DELETE在${at}提交：缺行凭原扣费/history恢复，guard原错后可重试`, async () => {
    const f = await fixture()
    try {
      const before = await missingRefundSnapshot(f.h)
      const observation = observed(f, at, async () => {
        if (at !== 'identity.first.2.before') expect(await refundCleanupFixture(f.h, f.target)).toBe(true)
        await deleteCleanupFixture(f.h, f.target)
      })
      if (at === 'failure.batch.1.before') {
        const error: unknown = await observation.verify().catch((error: unknown) => error)
        expect(error).toBe(observation.driverError())
        expect(error).toHaveProperty('message', expect.stringContaining('generation_failure_snapshot_guard'))
        expect(error instanceof Error ? error.stack : undefined).toBe(observation.driverStack())
        expect(observation.driverStack()).toBeTruthy()
      } else expect(await observation.verify()).toBe('refunded')
      observation.assertOrder()
      const refund = refunded(before)
      const expected = { ...refund, generations: refund.generations.filter(row => row.id !== 'source') }
      await assertSnapshot(f, expected)
      await repeat(f, observation.verify, 'refunded', expected)
      expect(observation.steps).toContain('history.batch.1.after')
    } finally { await f.h.close() }
  }, 30_000)
}

for (const at of ['history.batch.1.before', 'history.batch.1.after']) {
  it(`缺行history读取${at}原子注销：完整批次结果不拆分，后读只返回account_deleted`, async () => {
    const f = await fixture(true)
    try {
      const before = await missingRefundSnapshot(f.h)
      const observation = observed(f, at, () => deleteAccount(f))
      expect(await observation.verify()).toBe('account_deleted')
      observation.assertOrder()
      expect(observation.failures).toEqual([])
      await assertSnapshot(f, deleted(before))
      await repeat(f, observation.verify, 'account_deleted', deleted(before))
    } finally { await f.h.close() }
  }, 30_000)
}

for (const damage of ['driver', 'history'] as const) it(`缺行${damage}真实错误不能被已提交注销遮蔽为成功`, async () => {
  const f = await fixture(true)
  try {
    const observation = observed(f, 'history.batch.1.before', async () => {
      if (damage === 'history') await f.h.database.execute("UPDATE credit_ledger SET delta=9 WHERE idempotency_key='generation_refund:source'")
      await deleteAccount(f)
      if (damage === 'driver') await f.h.database.execute('ALTER TABLE credit_ledger RENAME TO refund_history_unavailable')
    }, damage === 'driver')
    const error: unknown = await observation.verify().catch((error: unknown) => error)
    observation.assertOrder()
    expect(error).toBeInstanceOf(Error)
    expect(error).toBe(observation.dependencyError())
    if (damage === 'driver') {
      expect(error).toBe(observation.driverError())
      expect(error).toHaveProperty('message', expect.stringContaining('credit_ledger'))
      expect(error instanceof Error ? error.stack : undefined).toBe(observation.driverStack())
      expect(observation.driverStack()).toBeTruthy()
    } else expect(error).toHaveProperty('message', expect.stringContaining('ledger mismatch'))
    expect(observation.steps).not.toContain('identity.first.2.before')
    // 坏历史是明确损坏边界，不把篡改后的三账称健康；只核拒绝时全表零写。
    expect(await missingRefundSnapshot(f.h, damage === 'driver')).toEqual(observation.afterChange())
    expect(await f.h.database.first("SELECT status FROM users WHERE id='owner'")).toEqual({ status: 'deleted' })
  } finally { await f.h.close() }
}, 30_000)
