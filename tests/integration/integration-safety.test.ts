import { describe, expect, it } from 'vitest'
import { integrationTargets } from '../../vitest.integration.config'

const valid = {
  TEST_DATABASE_URL: 'postgresql://shrimpreel_test:secret@127.0.0.1:55432/shrimpreel_test',
  TEST_REDIS_URL: 'redis://:secret@127.0.0.1:56379/0',
}

describe('集成测试启动安全边界', () => {
  it('只接受显式隔离的数据库和 Redis', () => {
    expect(integrationTargets(valid)).toEqual({
      databaseUrl: valid.TEST_DATABASE_URL, redisUrl: valid.TEST_REDIS_URL,
    })
  })

  it.each(['TEST_DATABASE_URL', 'TEST_REDIS_URL'])('缺少 %s 时拒绝启动', (key) => {
    expect(() => integrationTargets({ ...valid, [key]: undefined })).toThrow(key)
  })

  it.each([
    ['TEST_DATABASE_URL', 'postgresql://user:secret@127.0.0.1:5432/shrimpreel_test'],
    ['TEST_DATABASE_URL', 'postgresql://shrimpreel_test:secret@127.0.0.1:55432/production'],
    ['TEST_DATABASE_URL', 'postgresql://production:secret@127.0.0.1:55432/shrimpreel_test'],
    ['TEST_DATABASE_URL', 'postgresql://shrimpreel_test:secret@example.com:55432/shrimpreel_test'],
    ['TEST_REDIS_URL', 'redis://:secret@127.0.0.1:6379/0'],
    ['TEST_REDIS_URL', 'redis://:secret@example.com:56379/0'],
    ['TEST_REDIS_URL', 'redis://:secret@127.0.0.1:56379/1'],
    ['TEST_DATABASE_URL', 'not-a-url-secret'],
    ['TEST_REDIS_URL', 'not-a-url-secret'],
    ['TEST_DATABASE_URL', 'postgresql://shrimpreel_test@127.0.0.1:55432/shrimpreel_test'],
    ['TEST_DATABASE_URL', `${valid.TEST_DATABASE_URL}?options=-csearch_path=public`],
    ['TEST_REDIS_URL', `${valid.TEST_REDIS_URL}?db=1`],
  ])('拒绝错误目标 %s，错误不包含凭据', (key, value) => {
    let failure: unknown
    try { integrationTargets({ ...valid, [key]: value }) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).toContain(key)
    expect(String(failure)).not.toContain('secret')
  })

})
