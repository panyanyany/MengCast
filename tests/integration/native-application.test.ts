import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { parseNativeConfiguration } from '../../src/runtime/native-config'
import { createNativeApplication } from '../../src/server/platform/native-application'
import { createApiRedis } from '../../src/server/platform/redis-api'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { sha256Hex } from '../../src/server/util'
import { integrationTargets } from '../../vitest.integration.config'
import { setupInitialSubmission } from './submission-initial-contract'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { backupConnection } from './postgres-restore-harness'

/** 完整应用使用真实PG会话/账务、Redis和S3 SDK；不提供空路由或模拟用户中间件。 */
it('完整17组应用恢复真实会话，固定网站凭据边界且按当前身份授权', async () => {
  const targets = integrationTargets(process.env), h = await setupInitialSubmission('postgres', false)
  const redis = createApiRedis(targets.redisUrl)
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  let native: ReturnType<typeof createNativeApplication> | undefined
  let cacheCleared = false
  try {
    s3 = await createAccountS3Fixture()
    const configuration = parseNativeConfiguration({ DEPLOY_TARGET: 'vps', APP_ENV: 'development',
      SITE_URL: 'http://localhost:3000', API_URL: 'http://localhost:3001', DATABASE_URL: targets.databaseUrl, REDIS_URL: targets.redisUrl,
      R2_ENDPOINT: 'http://127.0.0.1:9000', R2_BUCKET_NAME: 'fixture-bucket', R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture-secret',
      SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef', PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' }, {
      project: `app-${randomUUID()}`, listen: { host: '127.0.0.1', port: 3001 }, limits: {
        auth: { count: 30, seconds: 60 }, upload: { count: 20, seconds: 60 }, generation: { count: 10, seconds: 60 }, diagnostics: { count: 30, seconds: 60 } } })
    native = createNativeApplication({ pool: h.pool!, redis, storage: s3.storage, outputStorage: s3.outputStorage,
      queue: { async enqueue() { throw new Error('Read-only requests must not enqueue generation') } } }, configuration, {
      trustedMetadata: () => ({ clientIp: '127.0.0.1', country: null }), dump: { connection: backupConnection(), schema: h.schema! } })
    const sessions = createPostgresSessionStore(h.pool!)
    await sessions.create({ id: await sha256Hex('owner-session'), userId: 'owner', expiresAt: '2099', createdAt: '2035', ip: null, userAgent: null })
    const request = (path: string, init: RequestInit = {}) => native!.app.request('http://localhost:3001' + path, {
      ...init, headers: { origin: 'http://localhost:3000', cookie: 'sid=owner-session', ...init.headers } })
    const response = await request('/api/me')
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
    expect(response.headers.get('access-control-allow-credentials')).toBe('true')
    expect(await response.json()).toMatchObject({ user: { id: 'owner', credits: 10 }, config: { devLogin: true, paymentProvider: 'mock' } })
    expect((await request('/api/account/export')).status).toBe(200)
    expect((await request('/api/credits/ledger')).status).toBe(200)
    expect((await request('/api/generations/generation')).status).toBe(200)
    expect((await request('/api/admin/stats')).status).toBe(403)
    const denied = await request('/api/generations/generation/share', { method: 'POST', headers: { origin: 'https://outside.example' } })
    expect(denied.status).toBe(403); expect(denied.headers.get('access-control-allow-origin')).toBeNull()
    expect(await denied.json()).toEqual({ error: 'bad_origin', message: 'bad_origin' })
    await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
    const banned = await request('/api/me')
    expect(banned.status).toBe(200); expect(await banned.json()).toMatchObject({ user: null })
    expect((await request('/api/account/export')).status).toBe(401)
    const logging = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const ready = await request('/api/health')
      expect(ready.status).toBe(200)
      expect(await ready.json()).toMatchObject({ ok: true, live: true, dependencies: { database: 'ready', redis: 'ready' } })
      await native.services.cache.clear(); cacheCleared = true
      await redis.close()
      const redisDown = await request('/api/health')
      expect(redisDown.status).toBe(503)
      expect(redisDown.headers.get('cache-control')).toBe('no-store')
      expect(redisDown.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
      expect(await redisDown.json()).toMatchObject({ ok: false, live: true, dependencies: { database: 'ready', redis: 'unavailable' } })
      await h.close()
      const bothDown = await request('/api/health')
      expect(bothDown.status).toBe(503)
      const result = await bothDown.json()
      expect(result).toMatchObject({ ok: false, live: true, dependencies: { database: 'unavailable', redis: 'unavailable' } })
      for (const secret of [targets.databaseUrl, targets.redisUrl, configuration.session.secret, 'password', 'stack']) {
        expect(JSON.stringify(result)).not.toContain(secret)
      }
      expect(logging).toHaveBeenCalledWith('[health] database unavailable', expect.objectContaining({ stage: 'query', callElapsedMs: expect.any(Number) }))
    } finally { logging.mockRestore() }
  } finally {
    try { if (!cacheCleared) await native?.services.cache.clear() }
    finally { try { await s3?.close() } finally { try { await redis.close() } finally { await h.close() } } }
  }
})

it('原生连接池区分网络拒绝与取连接超时', async () => {
  const { createServer } = await import('node:net')
  const { once } = await import('node:events')
  const { DiagnosticPostgresPool } = await import('../../src/server/platform/database/postgres-pool')
  const { postgresFailureDetails } = await import('../../src/server/postgres-diagnostics')
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture TCP port')
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  const refused = new DiagnosticPostgresPool({ host: '127.0.0.1', port: address.port })
  const exhausted = new DiagnosticPostgresPool({
    connectionString: integrationTargets(process.env).databaseUrl, max: 1, connectionTimeoutMillis: 500,
  })
  try {
    const refusedError: unknown = await refused.connect().catch(error => error)
    expect(postgresFailureDetails(refusedError)).toMatchObject({ stage: 'acquire', reason: 'ECONNREFUSED' })
    const client = await exhausted.connect()
    try {
      const timeout: unknown = await exhausted.connect().catch(error => error)
      expect(postgresFailureDetails(timeout)).toMatchObject({ stage: 'acquire', reason: 'pool_wait_timeout', pool: { total: 1, max: 1, idle: 0 } })
    } finally { client.release() }
  } finally { await Promise.all([refused.end(), exhausted.end()]) }
})
