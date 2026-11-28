import { expect, test } from 'vitest'
import { createPostgresHarness } from './postgres-harness'

test('独立测试 schema 可查询且关闭后删除自己的数据', async () => {
  const db = await createPostgresHarness()
  const schema = db.schema
  try {
    await db.pool.query('CREATE TABLE harness_account (credits integer NOT NULL)')
    await db.pool.query('INSERT INTO harness_account VALUES ($1)', [17])
    expect((await db.pool.query('SELECT credits FROM harness_account')).rows).toEqual([{ credits: 17 }])
  } finally {
    await db.close()
  }
  await expect(db.pool.query('SELECT 1')).rejects.toThrow(/after calling end/)
  const observer = await createPostgresHarness()
  try {
    expect((await observer.pool.query('SELECT to_regnamespace($1) AS schema', [schema])).rows).toEqual([{ schema: null }])
  } finally {
    await observer.close()
  }
})

test('错误数据库目标在连接前被拒绝且错误不回显凭据', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!)
  url.pathname = '/unapproved_test_database'
  url.password = 'credential_sentinel'
  const error = await createPostgresHarness({ ...process.env, TEST_DATABASE_URL: url.href }).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw new Error('预期目标校验错误')
  expect(error.message).toContain('不是批准的独立测试目标')
  expect(error.message).not.toContain('credential_sentinel')
})

test('仅允许显式测试目标，不借用默认或共享服务', async () => {
  const db = process.env.TEST_DATABASE_URL!
  const redis = process.env.TEST_REDIS_URL!
  for (const env of [
    {},
    { TEST_DATABASE_URL: db },
    { TEST_DATABASE_URL: db.replace(':55432/', ':5432/'), TEST_REDIS_URL: redis },
    { TEST_DATABASE_URL: db.replace('127.0.0.1', 'localhost'), TEST_REDIS_URL: redis },
    { TEST_DATABASE_URL: db, TEST_REDIS_URL: redis.replace(':56379/', ':6379/') },
  ]) {
    await expect(createPostgresHarness(env)).rejects.toThrow(/集成测试/)
  }
})

test('独立 schema 允许并行连接且无法读取其他用例的同名表', async () => {
  const first = await createPostgresHarness()
  const second = await createPostgresHarness()
  try {
    expect(first.schema).toMatch(/^shrimpreel_test_[a-f0-9]{32}$/)
    expect(second.schema).not.toBe(first.schema)
    await first.pool.query('CREATE TABLE isolated_balance (value integer)')
    const a = await first.pool.connect()
    const b = await first.pool.connect()
    try {
      expect((await a.query('SELECT current_schema() AS schema')).rows[0].schema).toBe(first.schema)
      expect((await b.query('SELECT current_schema() AS schema')).rows[0].schema).toBe(first.schema)
    } finally {
      a.release()
      b.release()
    }
    await expect(second.pool.query('SELECT * FROM isolated_balance')).rejects.toMatchObject({ code: '42P01' })
  } finally {
    await Promise.all([first.close(), second.close()])
    await first.close()
  }
})

test('连接失败保留 PostgreSQL 错误代码和堆栈而不输出密码', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!)
  url.password = 'credential_sentinel'
  const error = await createPostgresHarness({ ...process.env, TEST_DATABASE_URL: url.href }).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ code: '28P01' })
  if (!(error instanceof Error)) throw new Error('预期 PostgreSQL 原始错误')
  expect(error.stack).toContain(error.message)
  expect(error.stack).toMatch(/\n\s+at /)
  expect(error.stack).not.toContain('credential_sentinel')
  expect(error.message).not.toContain(url.href)
})
