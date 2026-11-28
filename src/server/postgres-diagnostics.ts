import { safeErrorStack } from './safe-error-stack'

interface PostgresFailureDetails {
  stage: 'acquire' | 'query'
  callElapsedMs: number
  sqlState?: string
  reason?: string
  pool?: { total: number; idle: number; waiting: number; max?: number; connectionTimeoutMs?: number }
}

const diagnostics = new WeakMap<Error, PostgresFailureDetails>()

/** 保留驱动异常对象和错误码，在各层共用经过筛选的诊断。 */
export function postgresFailureDetails(error: unknown) {
  return error instanceof Error ? diagnostics.get(error) : undefined
}

const networkCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'])

/** 只投影已知协议字段及固定原因，驱动异常消息可能包含查询值。 */
function postgresReason(error: Error, stage: PostgresFailureDetails['stage']) {
  const code = 'code' in error ? error.code : undefined
  if (typeof code === 'string' && networkCodes.has(code)) return code
  if (stage === 'acquire' && error.message === 'timeout exceeded when trying to connect') return 'pool_wait_timeout'
  if (stage === 'acquire' && error.message === 'Connection terminated due to connection timeout') return 'connect_timeout'
  if (stage === 'query' && error.message === 'Query read timeout') return 'query_read_timeout'
  return undefined
}

/** 采集安全诊断，待调用方判断此异常是否需要记为故障。 */
export function capturePostgresFailure(error: unknown, stage: 'acquire' | 'query', startedAt: number, pool?: PostgresFailureDetails['pool']) {
  if (!(error instanceof Error)) return
  const code = 'severity' in error && 'code' in error ? error.code : undefined
  const reason = postgresReason(error, stage)
  diagnostics.set(error, {
    stage, callElapsedMs: Math.round(performance.now() - startedAt),
    ...(typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { sqlState: code } : {}),
    ...(reason && { reason }),
    ...(pool && { pool }),
  })
}

/** 错误出口只投影已采集的数据库异常，其他异常沿用原日志处理。 */
export function postgresErrorLogValue(error: unknown): unknown {
  const details = postgresFailureDetails(error)
  if (details) return { ...details, stack: safeErrorStack(error) }
  if (error instanceof AggregateError) {
    const errors = error.errors.map(postgresErrorLogValue)
    if (errors.some((value, index) => !Object.is(value, error.errors[index]))) {
      return { name: 'AggregateError', stack: safeErrorStack(error), errors }
    }
  }
  return error
}

/** 队列和告警只得到安全副本，业务调用者仍能按原始异常做判断。 */
export function postgresErrorForTransport(error: unknown): Error | undefined {
  const details = postgresFailureDetails(error)
  if (!details && Object.is(postgresErrorLogValue(error), error)) return undefined
  const message = details
    ? `PostgreSQL ${details.stage} failed (${details.reason ?? details.sqlState ?? 'unknown'}, ${details.callElapsedMs} ms)`
    : 'PostgreSQL operation failed with multiple errors'
  const safe = new Error(message)
  safe.stack = [`Error: ${message}`, safeErrorStack(error)].filter(Boolean).join('\n')
  return safe
}
