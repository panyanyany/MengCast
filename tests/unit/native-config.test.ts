import pg from 'pg'
import Redis from 'ioredis'
import { expect, it } from 'vitest'
import { parseNativeConfiguration, type NativeRuntimeOptions } from '../../src/runtime/native-config'
import { NativeConfigurationError } from '../../src/runtime/native-config-values'

const source = () => ({ DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: 'http://localhost:3000', API_URL: 'http://localhost:3001',
  DATABASE_URL: 'postgresql://user:fixture-password@127.0.0.1:55432/database', REDIS_URL: 'redis://127.0.0.1:56379/0',
  R2_ENDPOINT: 'http://127.0.0.1:9000', R2_BUCKET_NAME: 'fixture-bucket', R2_ACCESS_KEY_ID: 'fixture-access', R2_SECRET_ACCESS_KEY: 'fixture-storage-secret',
  SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef', PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' })
const runtime = (): NativeRuntimeOptions => ({ project: 'fixture-project', listen: { host: '127.0.0.1', port: 3001 },
  // 与现Wrangler策略一致；diagnostics沿AUTH_LIMITER政策，不另开弱保护。
  limits: { auth: { count: 30, seconds: 60 }, upload: { count: 20, seconds: 60 }, generation: { count: 10, seconds: 60 }, diagnostics: { count: 30, seconds: 60 } } })

it('明确VPS目标与普通能力配置；公开投影不泄露私有值，输入后续变化不改变解析结果', () => {
  const input = { ...source(), UNRELATED_SECRET: 'do-not-project' }, options = runtime()
  const config = parseNativeConfiguration(input, options)
  expect(config.public).toEqual({ target: 'vps', siteUrl: input.SITE_URL, apiUrl: input.API_URL, relativeApi: false })
  expect(config.trustedOrigins).toEqual([input.SITE_URL, input.API_URL])
  expect(config.storage).toEqual({ endpoint: input.R2_ENDPOINT, bucket: input.R2_BUCKET_NAME, region: 'auto', accessKeyId: input.R2_ACCESS_KEY_ID, secretAccessKey: input.R2_SECRET_ACCESS_KEY })
  expect(config.databaseUrl).toBe(input.DATABASE_URL)
  expect(config.redisUrl).toBe(input.REDIS_URL)
  expect(config.session).toEqual({ secret: input.SESSION_SECRET, cookieName: 'sid', secureCookie: false })
  expect(config.limits).toEqual(options.limits)
  expect(JSON.stringify(config.public)).not.toContain('fixture-password')
  expect(config).not.toHaveProperty('UNRELATED_SECRET')
  input.SESSION_SECRET = 'changed'; options.limits.auth.count = 999
  expect(config.session.secret).toHaveLength(48)
  expect(config.limits.auth.count).toBe(30)
})

it('HTTPS固定API构造OAuth callback、视频地址与安全cookie，网站仅给通知使用', () => {
  const input = { ...source(), APP_ENV: 'production', SITE_URL: 'https://site.example', API_URL: 'https://api.example',
    R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com', PAYMENT_PROVIDER: 'stripe', VIDEO_PROVIDER: 'fal', MODERATION_PROVIDER: 'openai',
    GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'google-secret', STRIPE_SECRET_KEY: 'stripe-secret', STRIPE_WEBHOOK_SECRET: 'whsec-private',
    FAL_KEY: 'fal-secret', OPENAI_API_KEY: 'openai-secret', ADMIN_EMAILS: 'OWNER@example.com', EMAIL_FROM: 'from@example.com', RESEND_API_KEY: 'resend-secret' }
  const config = parseNativeConfiguration(input, runtime())
  expect(config.production).toBe(true)
  expect(config.google.oauth).toEqual({ clientId: 'client', clientSecret: 'google-secret', redirectUri: 'https://api.example/api/auth/google/callback' })
  expect(config.session.cookieName).toBe('__Host-sid')
  expect(config.session.secureCookie).toBe(true)
  expect(config.video.SITE_URL).toBe('https://api.example')
  expect(config.notifications.email.siteUrl).toBe('https://site.example')
  expect(config.webhooks.stripeWebhookSecret).toBe('whsec-private')
  expect(config.notifications.adminEmails).toBe('OWNER@example.com')
})

for (const key of ['DATABASE_URL', 'REDIS_URL', 'R2_ENDPOINT', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'SESSION_SECRET']) {
  it(`${key}缺失明确拒绝，不用假的平台绑定或默认秘密补齐`, () => {
    expect(() => parseNativeConfiguration({ ...source(), [key]: '' }, runtime())).toThrow(NativeConfigurationError)
  })
}

for (const patch of [
  { DEPLOY_TARGET: 'workers' }, { DEPLOY_TARGET: '' }, { APP_ENV: 'unknown' }, { API_URL: 'http://localhost:3000' },
  { SITE_URL: 'https://site.example/path' }, { DATABASE_URL: 'https://user:do-not-leak@example.com' },
  { REDIS_URL: 'postgres://user:do-not-leak@example.com/db' }, { R2_ENDPOINT: 'https://user:do-not-leak@example.com' },
  { SESSION_SECRET: 'short-do-not-leak' }, { TURNSTILE_SITE_KEY: 'site-only' }, { GOOGLE_CLIENT_SECRET: 'secret-only' },
]) {
  it(`无效配置拒绝且错误不回显私有输入：${Object.keys(patch).join('/')}`, () => {
    let observed: unknown
    try { parseNativeConfiguration({ ...source(), ...patch }, runtime()) } catch (error) { observed = error }
    expect(observed).toBeInstanceOf(NativeConfigurationError)
    expect(String(observed)).not.toContain('do-not-leak')
  })
}

it('生产mock/HTTP地址拒绝，监听与限流必须明确有界，不在解析期间打开依赖资源', () => {
  const secure = { ...source(), APP_ENV: 'production', SITE_URL: 'https://site.example', API_URL: 'https://api.example', R2_ENDPOINT: 'https://storage.example' }
  expect(() => parseNativeConfiguration(secure, runtime())).toThrow('mock forbidden')
  expect(() => parseNativeConfiguration({ ...source(), APP_ENV: 'staging' }, runtime())).toThrow('HTTPS required')
  expect(() => parseNativeConfiguration(source(), { ...runtime(), listen: { host: '0.0.0.0', port: 3001 } })).toThrow('loopback required')
  for (const port of [0, 65536, 1.5, NaN]) expect(() => parseNativeConfiguration(source(), { ...runtime(), listen: { host: '127.0.0.1', port } })).toThrow('listen.port')
  const options = runtime(); options.limits.upload.count = 0
  expect(() => parseNativeConfiguration(source(), options)).toThrow('limits.upload.count')
})

it('统计只解析已登记私有HTTPS origin，不向公开构建配置投影', () => {
  const config = parseNativeConfiguration({ ...source(), UMAMI_ORIGIN: 'https://analytics.private.example' }, runtime())
  expect(config.umami).toEqual({ APP_ENV: 'development', UMAMI_ORIGIN: 'https://analytics.private.example' })
  expect(JSON.stringify(config.public)).not.toContain('analytics.private.example')
  expect(parseNativeConfiguration(source(), runtime()).umami.UMAMI_ORIGIN).toBeUndefined()
  for (const value of ['http://analytics.private.example', 'https://user:private-password@analytics.private.example',
    'https://analytics.private.example/path', 'https://analytics.private.example?token=private-password']) {
    let error: unknown
    try { parseNativeConfiguration({ ...source(), UMAMI_ORIGIN: value }, runtime()) } catch (cause) { error = cause }
    expect(error).toBeInstanceOf(NativeConfigurationError)
    expect(String(error)).not.toContain('private-password')
    expect(String(error)).not.toContain('analytics.private.example')
  }
})

it('数据库分项支持默认端口、IPv6和特殊字符密码，公开投影不包含凭据', () => {
  const password = ' p@ss:#/% word '
  const input = { ...source(), DATABASE_URL: '', DATABASE_HOST: '::1', DATABASE_NAME: 'report db', DATABASE_USER: 'user@name', DATABASE_PASSWORD: password, DATABASE_SSLMODE: 'verify-full' }
  const config = parseNativeConfiguration(input, runtime())
  const url = new URL(config.databaseUrl)
  expect(url.hostname).toBe('[::1]')
  expect(url.port).toBe('5432')
  expect(decodeURIComponent(url.username)).toBe(input.DATABASE_USER)
  expect(decodeURIComponent(url.password)).toBe(password)
  expect(decodeURIComponent(url.pathname.slice(1))).toBe(input.DATABASE_NAME)
  expect(url.searchParams.get('sslmode')).toBe('verify-full')
  expect(new pg.Client({ connectionString: config.databaseUrl })).toMatchObject({
    connectionParameters: { password, user: input.DATABASE_USER, database: input.DATABASE_NAME },
  })
  expect(JSON.stringify(config.public)).not.toContain(password)
})

it('数据库分项缺失、端口错误或与旧URL混用时明确拒绝且不泄露密码', () => {
  const input = { ...source(), DATABASE_URL: '', DATABASE_HOST: 'localhost', DATABASE_NAME: 'report', DATABASE_USER: 'user', DATABASE_PASSWORD: 'private-db-password' }
  for (const patch of [{ DATABASE_NAME: '.' }, { DATABASE_NAME: '..' }, { DATABASE_NAME: 'report/db' }, { DATABASE_PASSWORD: '' }, { DATABASE_PORT: '65536' }, { DATABASE_PORT: '1.5' }, { DATABASE_HOST: 'localhost:5432' }, { DATABASE_SSLMODE: 'invalid' }, { DATABASE_URL: source().DATABASE_URL }]) {
    let error: unknown
    try { parseNativeConfiguration({ ...input, ...patch }, runtime()) } catch (cause) { error = cause }
    expect(error).toBeInstanceOf(NativeConfigurationError)
    expect(String(error)).not.toContain(input.DATABASE_PASSWORD)
  }
})

// URL编码往返覆盖Redis ACL认证，测试不连接真实服务。
it('Redis分项支持默认值、TLS和原样认证，并拒绝错误或混合配置', () => {
  const input = { ...source(), REDIS_URL: '', REDIS_HOST: '::1', REDIS_USER: 'user@name', REDIS_PASSWORD: ' p@ss:#/% word ', REDIS_TLS: 'true' }
  const url = new URL(parseNativeConfiguration(input, runtime()).redisUrl)
  expect(url.protocol).toBe('rediss:')
  expect(url.hostname).toBe('[::1]')
  expect(url.port).toBe('6379')
  expect(url.pathname).toBe('/0')
  expect(decodeURIComponent(url.username)).toBe(input.REDIS_USER)
  expect(decodeURIComponent(url.password)).toBe(input.REDIS_PASSWORD)
  const client = new Redis(url.href, { lazyConnect: true })
  try { expect(client.options).toMatchObject({ username: input.REDIS_USER, password: input.REDIS_PASSWORD, db: 0, tls: {} }) }
  finally { client.disconnect() }
  const anonymous = new URL(parseNativeConfiguration({ ...source(), REDIS_URL: '', REDIS_HOST: 'localhost' }, runtime()).redisUrl)
  expect(anonymous.username).toBe('')
  expect(anonymous.password).toBe('')
  for (const patch of [{ REDIS_HOST: '' }, { REDIS_HOST: 'localhost:6379' }, { REDIS_PORT: '0' }, { REDIS_DB: '-1' }, { REDIS_TLS: 'yes' }, { REDIS_URL: source().REDIS_URL }]) {
    let error: unknown
    try { parseNativeConfiguration({ ...input, ...patch }, runtime()) } catch (cause) { error = cause }
    expect(error).toBeInstanceOf(NativeConfigurationError)
    expect(String(error)).not.toContain(input.REDIS_PASSWORD)
  }
})
