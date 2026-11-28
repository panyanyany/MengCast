import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ledgerStatements } from '#/server/credits'
import { isCheckViolation } from '#/server/platform/database/errors'
import { dailyCapGuard, generationEligibilityGuards } from '#/server/platform/database/generation-guards'
import { d1Shim, migrate } from './d1-sqlite'

const now = '2026-10-27T23:59:00.000Z'
describe('生成准入精确断言', () => {
  let sqlite: DatabaseSync
  let db: D1Database
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite, 1, 22)
    db = d1Shim(sqlite) as unknown as D1Database
    sqlite.exec(`INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com','${now}'),('other','other@example.com','${now}');
      INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
      VALUES ('upload','u','uploads/u/upload','image/png',1,'${now}')`)
  })
  afterEach(() => sqlite.close())
  // 使用真实任务和事务验证插入后计数，不以调用次数代替额度与回滚结果。
  const generation = (id: string, created = now, status = 'queued') => db.prepare(`INSERT INTO generations
    (id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,created_at,updated_at)
    VALUES (?,'u','default','short',5,1,'upload','mock',?,?,?)`).bind(id, status, created, created)
  const count = () => sqlite.prepare('SELECT COUNT(*) AS n FROM generations').get()

  it('旧日限与新日限均回滚超额；迁移保留业务和旧断言数据并提供新身份', async () => {
    await db.batch([generation('old')])
    // 真实旧 schema 的既有日限 SQL，只能归因到共用的积分断言。
    const old = await db.batch([generation('rejected'), db.prepare('INSERT INTO credit_guard SELECT COUNT(*) <= 1 FROM generations')])
      .catch((error: unknown) => error)
    expect(isCheckViolation(old, 'credit_allocation_guard')).toBe(true)
    expect(isCheckViolation(old, 'generation_daily_cap_guard')).toBe(false)
    sqlite.exec('INSERT INTO credit_guard VALUES (1)')
    migrate(sqlite, 23, 23)
    expect(sqlite.prepare('SELECT ok FROM credit_guard').all()).toEqual([{ ok: 1 }])
    const failure = await db.batch([generation('new'), ...dailyCapGuard(db, 1, now)]).catch((error: unknown) => error)
    expect(isCheckViolation(failure, 'generation_daily_cap_guard')).toBe(true)
    expect(isCheckViolation(failure, 'credit_allocation_guard')).toBe(false)
    expect(count()).toEqual({ n: 1 })
  })

  it('UTC 昨日不计、零上限不限制，成功断言不留行', async () => {
    // 当前准入规则依赖上传ready资格，真实升级到引入该列的迁移。
    migrate(sqlite, 23, 27)
    await db.batch([generation('yesterday', '2026-10-26T23:59:59.999Z')])
    await db.batch([generation('today'), ...dailyCapGuard(db, 1, now), ...generationEligibilityGuards(db, 'u', 'upload')])
    expect(dailyCapGuard(db, 0, now)).toEqual([])
    await db.batch([generation('unlimited'), ...dailyCapGuard(db, 0, now), ...generationEligibilityGuards(db, 'u', 'upload')])
    for (const table of ['generation_daily_guard', 'generation_active_guard', 'generation_account_guard', 'generation_upload_guard'])
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 })
    expect(count()).toEqual({ n: 3 })
  })

  it.each([
    ["UPDATE users SET status='deleted' WHERE id='u'", 'generation_account_active_guard'],
    ["UPDATE uploads SET user_id='other'", 'generation_upload_eligible_guard'],
    ["UPDATE uploads SET expired_at='2026-10-27'", 'generation_upload_eligible_guard'],
    ['', 'generation_active_cap_guard'],
  ])('资格失败回滚任务及账务：%s', async (change, constraint) => {
    // 使用当前guard时同步真实schema；历史迁移与错误分类测试仍保留原边界。
    migrate(sqlite, 23, 27)
    if (change) sqlite.exec(change)
    else await db.batch([generation('one'), generation('two'), generation('three')])
    const before = count()
    const failure = await db.batch([generation('rejected'), ...ledgerStatements(db, {
      userId: 'u', delta: 1, reason: 'admin_adjust', idempotencyKey: 'rollback',
    }), ...generationEligibilityGuards(db, 'u', 'upload')]).catch((error: unknown) => error)
    expect(isCheckViolation(failure, constraint)).toBe(true)
    expect(isCheckViolation(failure, 'credit_allocation_guard')).toBe(false)
    expect(count()).toEqual(before)
    expect(sqlite.prepare('SELECT credits FROM users WHERE id=\'u\'').get()).toEqual({ credits: 0 })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_ledger').get()).toEqual({ n: 0 })
  })

  it('未知真实 CHECK 不归为准入或余额错误，cause 和堆栈不变', () => {
    migrate(sqlite, 23, 23)
    sqlite.exec('CREATE TABLE unknown_guard(ok INTEGER CONSTRAINT unknown_admission CHECK(ok=1))')
    let cause: unknown
    try { sqlite.exec('INSERT INTO unknown_guard VALUES (0)') } catch (error) { cause = error }
    expect(cause).toBeInstanceOf(Error)
    const failure = new Error('D1 failure', { cause }), stack = failure.stack
    for (const name of ['generation_daily_cap_guard', 'generation_active_cap_guard', 'generation_account_active_guard', 'generation_upload_eligible_guard', 'credit_allocation_guard'])
      expect(isCheckViolation(failure, name)).toBe(false)
    expect(failure.cause).toBe(cause)
    expect(failure.stack).toBe(stack)
  })
})
