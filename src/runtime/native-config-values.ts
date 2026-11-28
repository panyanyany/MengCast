import { postgresConfigurationIssues, redisConfigurationIssues } from '../server/config-health'

/** 配置错误只指明键和原因，不携带输入值或可能含凭据的URL解析cause。 */
export class NativeConfigurationError extends Error {
  constructor(readonly key: string, reason: string) { super(`Invalid ${key}: ${reason}`); this.name = 'NativeConfigurationError' }
}

export type NativeConfigurationInput = Readonly<Record<string, string | undefined>>

/** 空白等同未配置；私钥正文内部换行原样保留。 */
export function optional(input: NativeConfigurationInput, key: string): string | undefined {
  return input[key]?.trim() || undefined
}

export function required(input: NativeConfigurationInput, key: string): string {
  const value = optional(input, key)
  if (!value) throw new NativeConfigurationError(key, 'required')
  return value
}

export function choice<T extends string>(input: NativeConfigurationInput, key: string, choices: readonly T[]): T {
  const value = required(input, key)
  const selected = choices.find(item => item === value)
  if (!selected) throw new NativeConfigurationError(key, 'unsupported value')
  return selected
}

/** 启动参数不是新增环境变量；监听和策略数值必须在建连接前拒绝异常。 */
export function integer(key: string, value: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new NativeConfigurationError(key, 'positive bounded integer required')
  return value
}

/** 原生宿主和部署工具共用监听约束，通过后才能格式化 NGINX 上游。 */
export function nativeListener(host: unknown, port: unknown) {
  if (host !== '127.0.0.1' && host !== '::1') throw new NativeConfigurationError('listen.host', 'loopback required')
  if (typeof port !== 'number') throw new NativeConfigurationError('listen.port', 'positive bounded integer required')
  return { host, port: integer('listen.port', port, 65_535) }
}

/** 统一编码分项配置；错误示范：直接拼接密码会把@、#等字符误当作URL结构。 */
export function postgresConnectionUrl(input: NativeConfigurationInput): string {
  const issue = postgresConfigurationIssues(input)[0]
  if (issue) throw new NativeConfigurationError(issue.key, issue.message)
  if (optional(input, 'DATABASE_URL')) return required(input, 'DATABASE_URL')
  const host = required(input, 'DATABASE_HOST')
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const url = new URL(`postgresql://${bracketed}`)
  url.port = optional(input, 'DATABASE_PORT') || '5432'
  url.username = encodeURIComponent(required(input, 'DATABASE_USER'))
  // 密码保留首尾空格；.env内用引号明确边界，不进行二次URL解码。
  url.password = encodeURIComponent(input.DATABASE_PASSWORD!)
  url.pathname = `/${encodeURIComponent(required(input, 'DATABASE_NAME'))}`
  const ssl = optional(input, 'DATABASE_SSLMODE')
  if (ssl) url.searchParams.set('sslmode', ssl)
  return url.href
}

/** Redis认证字段自动编码；不配置认证时保持匿名连接。 */
export function redisConnectionUrl(input: NativeConfigurationInput): string {
  const issue = redisConfigurationIssues(input)[0]
  if (issue) throw new NativeConfigurationError(issue.key, issue.message)
  if (optional(input, 'REDIS_URL')) return required(input, 'REDIS_URL')
  const host = required(input, 'REDIS_HOST')
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const url = new URL(`${optional(input, 'REDIS_TLS') === 'true' ? 'rediss' : 'redis'}://${bracketed}`)
  url.port = optional(input, 'REDIS_PORT') || '6379'
  url.pathname = `/${optional(input, 'REDIS_DB') || '0'}`
  url.username = encodeURIComponent(input.REDIS_USER || '')
  url.password = encodeURIComponent(input.REDIS_PASSWORD || '')
  return url.href
}
