import { parseEnv } from 'node:util'
import { expect, it } from 'vitest'
import { parseEnvironmentFile, setEnvironmentValue } from '../../src/build/environment-file'
import { redactWorkerSecrets, workerEnvironment } from '../../src/build/worker-environment'

it('密钥同步复用 Node 的注释、转义、跨行和美元符号语义，并保留重复声明', () => {
  const text = 'FAL_KEY=canary#comment\nSESSION_SECRET="literal$dollar\\nnext"\nexport WAFFO_PRIVATE_KEY = "first\nsecond"\nFAL_KEY=last\n'
  const parsed = parseEnvironmentFile(text)
  expect(parsed.errors).toEqual([])
  expect(parsed.entries).toEqual([
    ['FAL_KEY', 'canary'], ['SESSION_SECRET', 'literal$dollar\nnext'], ['WAFFO_PRIVATE_KEY', 'first\nsecond'], ['FAL_KEY', 'last'],
  ])
  expect(Object.fromEntries(parsed.entries)).toEqual(parseEnv(text))
  expect(parseEnvironmentFile('SECRET=valid\ninvalid private-value').errors).toEqual(['第 2 行不是 KEY=VALUE'])
})

it('支付配置替换 export 与空格声明，不追加同名键，也不改动其他字段', () => {
  const original = '# 保留说明\r\nexport STRIPE_PRODUCTS = \'old\' # 商品说明\r\nOTHER="keep$value"\r\n'
  const updated = setEnvironmentValue(original, 'STRIPE_PRODUCTS', '\'{"starter":"price_new"}\'')
  expect(updated).toBe('# 保留说明\r\nexport STRIPE_PRODUCTS = \'{"starter":"price_new"}\' # 商品说明\r\nOTHER="keep$value"\r\n')
  expect(parseEnvironmentFile(updated).entries.filter(([name]) => name === 'STRIPE_PRODUCTS')).toHaveLength(1)
  expect(setEnvironmentValue(updated, 'STRIPE_PRODUCTS', '\'{"starter":"price_new"}\'')).toBe(updated)
  expect(() => setEnvironmentValue('FAL_KEY=a\nexport FAL_KEY=b\n', 'FAL_KEY', 'c')).toThrow('FAL_KEY 重复出现')
  expect(setEnvironmentValue('OTHER=keep', 'STRIPE_PRODUCTS', "'new'")).toBe("OTHER=keep\nSTRIPE_PRODUCTS='new'\n")
})

it('Worker 只接收已登记参数和密钥，并将密钥作为隐藏绑定传递', () => {
  const result = workerEnvironment({ APP_ENV: 'staging' }, {
    APP_ENV: 'development', SESSION_SECRET: 'literal$secret', HOST_KIND: 'development-vps', DATABASE_URL: 'private-db', UNREGISTERED: 'private-process',
  }, 'SESSION_SECRET=\nDATABASE_URL=\n# APP_ENV=development\n')
  expect(result.values).toEqual({ APP_ENV: 'development', SESSION_SECRET: 'literal$secret' })
  expect(result.bindings.SESSION_SECRET).toEqual({ type: 'secret_text', value: 'literal$secret' })
})

it('绑定展示脱敏原文和 JSON 转义的多行密钥，同时保留错误上下文', () => {
  const value = 'private\nkey"value'
  const message = `绑定 SESSION_SECRET=${JSON.stringify(value)}；错误: failed\n${value}`
  expect(redactWorkerSecrets(message, [value, ''])).toBe('绑定 SESSION_SECRET="(hidden)"；错误: failed\n(hidden)')
})

it('长密钥被绑定表截断和着色后仍按字段名隐藏，不删掉其他错误上下文', () => {
  const value = 'private-prefix-' + 'x'.repeat(100)
  const message = 'Your bindings:\n\u001b[32menv.SESSION_SECRET\u001b[0m ("private-prefix-xxx…") Variable\nenv.APP_ENV ("development") Variable\nError: connection failed'
  const output = redactWorkerSecrets(message, [value], ['SESSION_SECRET'])
  expect(output).not.toContain('private-prefix')
  expect(output).toContain('env.SESSION_SECRET ("(hidden)")')
  expect(output).toContain('env.APP_ENV ("development") Variable\nError: connection failed')
})

// 新登记的原生连接字段不能通过示例密钥名单流入Worker。
it('Worker环境排除全部数据库和Redis分项', () => {
  const names = ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_NAME', 'DATABASE_USER', 'DATABASE_PASSWORD', 'DATABASE_SSLMODE', 'REDIS_HOST', 'REDIS_PORT', 'REDIS_DB', 'REDIS_USER', 'REDIS_PASSWORD', 'REDIS_TLS']
  const input = Object.fromEntries(names.map(name => [name, 'native-private-value']))
  const result = workerEnvironment({}, input, names.map(name => `${name}=`).join('\n'))
  expect(result.values).toEqual({})
  expect(result.secretNames).toEqual([])
})
