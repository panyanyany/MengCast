import { expect, it } from 'vitest'
import { checkConfig, REQUIRED_BINDINGS, type ConfigInput } from '../../src/server/config-health'
import { parseNativeConfiguration } from '../../src/runtime/native-config'
import { nativeConfigIssues } from '../../src/server/platform/native-config-summary'

/** 独立上线声明数据，不填CF绑定模拟原生依赖，也不代表任何服务真实连通。 */
function ready(): ConfigInput {
  return { target: 'vps', vars: {
    DEPLOY_TARGET: 'vps', APP_ENV: 'production', SITE_URL: 'https://moonhop.ai', API_URL: 'https://api.moonhop.ai',
    R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com', R2_BUCKET_NAME: 'moonhop-media',
    PAYMENT_PROVIDER: 'dodo', DODO_ENVIRONMENT: 'live', DODO_PRODUCTS: '{"starter":"p1"}',
    VIDEO_PROVIDER: 'fal', MODERATION_PROVIDER: 'openai', GOOGLE_CLIENT_ID: 'google-client',
    ADMIN_EMAILS: 'ops@moonhop.ai', EMAIL_FROM: 'noreply@moonhop.ai', TURNSTILE_SITE_KEY: 'turnstile-site',
  }, secrets: {
    DATABASE_URL: 'postgresql://user:never-echo-password@127.0.0.1/db', REDIS_URL: 'redis://:never-echo-password@127.0.0.1/0',
    R2_ACCESS_KEY_ID: 'storage-access', R2_SECRET_ACCESS_KEY: 'never-echo-secret', SESSION_SECRET: 'a'.repeat(64),
    GOOGLE_CLIENT_SECRET: 'google-secret', DODO_API_KEY: 'dodo-secret', DODO_WEBHOOK_SECRET: 'dodo-webhook',
    FAL_KEY: 'fal-secret', OPENAI_API_KEY: 'openai-secret', TURNSTILE_SECRET_KEY: 'turnstile-secret', RESEND_API_KEY: 'resend-secret',
  }, bindings: [], packageIds: ['starter'], planIds: [], siteDomain: 'moonhop.ai' }
}

it('VPS完整声明不要求CF绑定；默认Workers仍精确要求原绑定集合', () => {
  const input = ready()
  expect(checkConfig(input)).toEqual([])
  const workers = { ...input, target: undefined }
  expect(checkConfig(workers)).toEqual([{ level: 'error', key: 'bindings', message: `缺少绑定：${REQUIRED_BINDINGS.join('、')}` }])
  expect(checkConfig({ ...workers, target: 'workers' })).toEqual(checkConfig(workers))
  expect(checkConfig({ ...workers, bindings: REQUIRED_BINDINGS })).toEqual([])
})

for (const key of ['DATABASE_URL', 'REDIS_URL', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
  it(`${key}必须有实际原生值；doctor式已登记true不能代替已解析地址或凭据`, () => {
    const values: (true | undefined)[] = [undefined, true]
    for (const value of values) {
      const input = ready(); input.secrets[key] = value
      expect(checkConfig(input)).toContainEqual(expect.objectContaining({ level: 'error', key }))
      expect(checkConfig(input).some(issue => issue.key === 'bindings')).toBe(false)
    }
  })
}

for (const key of ['API_URL', 'R2_ENDPOINT', 'R2_BUCKET_NAME']) {
  it(`${key}缺失明确报本键，不过滤Workers错误伪装健康`, () => {
    const input = ready(); input.vars[key] = ''
    expect(checkConfig(input)).toContainEqual(expect.objectContaining({ level: 'error', key }))
  })
}

it('私有地址坏协议/凭据路径及同源API拒绝；所有问题不泄露私有值', () => {
  const input = ready()
  input.secrets.DATABASE_URL = 'https://user:never-echo-password@database.invalid'
  input.secrets.REDIS_URL = 'postgresql://user:never-echo-password@redis.invalid/db'
  input.vars.R2_ENDPOINT = 'https://user:never-echo-secret@storage.invalid'
  input.vars.API_URL = input.vars.SITE_URL
  const issues = checkConfig(input)
  expect(issues.filter(issue => issue.level === 'error').map(issue => issue.key)).toEqual(['API_URL', 'DATABASE_URL', 'REDIS_URL', 'R2_ENDPOINT'])
  expect(JSON.stringify(issues)).not.toContain('never-echo')
})

it('原Google/支付/视频/会话规则同时执行；VPS未配Resend明确不能发信', () => {
  const input = ready()
  for (const key of ['GOOGLE_CLIENT_SECRET', 'DODO_WEBHOOK_SECRET', 'FAL_KEY', 'RESEND_API_KEY']) delete input.secrets[key]
  input.secrets.SESSION_SECRET = 'short'
  const issues = checkConfig(input)
  expect(issues.filter(issue => issue.level === 'error').map(issue => issue.key)).toEqual(['GOOGLE_CLIENT_SECRET', 'SESSION_SECRET', 'DODO_WEBHOOK_SECRET', 'FAL_KEY'])
  expect(issues).toContainEqual({ level: 'warn', key: 'RESEND_API_KEY', message: '未配置 RESEND_API_KEY：VPS 不具备 send_email binding，交易邮件和管理员提醒不会发送' })
  expect(JSON.stringify(issues)).not.toContain('wrangler secret put')
})

it('实际解析对象显式投影成熟规则，运营切Stripe后检查真实Stripe密钥/商品而非默认Dodo', () => {
  const input = ready()
  // 原生parser读取字符串；doctor式true不在此原生合同中，不用Env断言。
  const strings = Object.fromEntries(Object.entries({ ...input.vars, ...input.secrets }).map(([key, value]) => [key, typeof value === 'string' ? value : undefined]))
  const configuration = parseNativeConfiguration(strings, { project: 'native-config', listen: { host: '127.0.0.1', port: 3001 },
    limits: { auth: { count: 30, seconds: 60 }, upload: { count: 20, seconds: 60 }, generation: { count: 10, seconds: 60 }, diagnostics: { count: 30, seconds: 60 } } })
  const catalog = { packageIds: ['starter'], planIds: [], siteDomain: 'moonhop.ai' }
  expect(nativeConfigIssues(configuration, catalog)).toEqual([])
  const issues = nativeConfigIssues(configuration, catalog, 'stripe')
  expect(issues.filter(issue => issue.level === 'error').map(issue => issue.key)).toEqual(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRODUCTS'])
  expect(JSON.stringify(issues)).not.toContain('never-echo')
})

it('VPS体检与启动共用分项校验，混合配置明确报错且不回显密码', () => {
  const input = ready()
  delete input.secrets.DATABASE_URL
  delete input.secrets.REDIS_URL
  Object.assign(input.secrets, { DATABASE_HOST: 'localhost', DATABASE_NAME: 'app', DATABASE_USER: 'app', DATABASE_PASSWORD: 'private-split-password', REDIS_HOST: 'localhost', REDIS_TLS: 'false' })
  expect(checkConfig(input)).toEqual([])
  input.secrets.DATABASE_URL = 'postgresql://user:private-old-password@localhost/app'
  expect(checkConfig(input)).toContainEqual(expect.objectContaining({ key: 'DATABASE_URL', level: 'error' }))
  input.secrets.REDIS_PORT = '65536'
  expect(checkConfig(input)).toContainEqual(expect.objectContaining({ key: 'REDIS_PORT', level: 'error' }))
  expect(JSON.stringify(checkConfig(input))).not.toContain('private-')
})
