import { setTimeout as delay } from 'node:timers/promises'

type EditorialProviderFailure = 'temporary' | 'rate-limited' | 'credentials' | 'invalid-input' |
  'invalid-response' | 'unavailable' | 'network' | 'timeout'

export class EditorialProviderError extends Error {
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(readonly code: EditorialProviderFailure, { status, retryAfterMs }: { status?: number; retryAfterMs?: number } = {}) {
    super('采编供应商调用失败：' + code)
    this.name = 'EditorialProviderError'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

export type EditorialProvider<T> = {
  // 供应商名称由程序登记，用于脱敏日志，不采用请求内容。
  name: string
  request(signal: AbortSignal): Promise<T>
}

export type EditorialProviderOptions = {
  timeoutMs?: number
  attemptTimeoutMs?: number
  onAttempt?: (event: { provider: string; attempt: number; result: EditorialProviderFailure | 'success'; status?: number; elapsedMs?: number }) => void
}

const temporaryStatuses = [500, 502, 503, 504]
const retryWaits = [250, 500]

/** 只从 HTTP 状态和标准等待头提取错误，响应正文不会进入诊断。 */
export function editorialHttpError(response: Response): EditorialProviderError {
  const { status } = response
  if (status === 429) {
    const retryAfter = response.headers.get('retry-after')?.trim()
    const milliseconds = retryAfter && (/^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Math.max(0, Date.parse(retryAfter) - Date.now()))
    return new EditorialProviderError('rate-limited', {
      status, retryAfterMs: typeof milliseconds === 'number' && Number.isFinite(milliseconds) ? milliseconds : undefined,
    })
  }
  if (status === 401 || status === 403) return new EditorialProviderError('credentials', { status })
  if (status === 400 || status === 422) return new EditorialProviderError('invalid-input', { status })
  if (status === 408) return new EditorialProviderError('timeout', { status })
  if (temporaryStatuses.includes(status)) return new EditorialProviderError('temporary', { status })
  return new EditorialProviderError('unavailable', { status })
}

/** 每次尝试拥有独立的超时，主供应商超时不会复用已取消的连接信号。 */
async function requestWithTimeout<T>(provider: EditorialProvider<T>, timeout: number): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(() => provider.request(controller.signal)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new EditorialProviderError('timeout')
          reject(error)
          controller.abort(error)
        }, timeout)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 顺序调用等价的只读采编供应商。建单、生成和其他写入操作继续使用各自的回执和幂等流程。 */
export async function callEditorialProviders<T>(providers: readonly EditorialProvider<T>[], {
  timeoutMs = 30_000, attemptTimeoutMs = 8_000, onAttempt,
}: EditorialProviderOptions = {}): Promise<{ value: T; provider: string }> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(attemptTimeoutMs) || attemptTimeoutMs < 1 ||
      timeoutMs > 2_147_483_647 || attemptTimeoutMs > 2_147_483_647) throw new EditorialProviderError('invalid-input')
  const deadline = performance.now() + timeoutMs
  let failure = new EditorialProviderError('unavailable')
  for (const provider of providers) {
    for (let attempt = 1; attempt <= retryWaits.length + 1; attempt++) {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) throw failure
      const started = performance.now()
      const elapsedMs = () => Math.round(performance.now() - started)
      let value: T
      try {
        value = await requestWithTimeout(provider, Math.min(attemptTimeoutMs, remaining))
      } catch (error) {
        failure = error instanceof EditorialProviderError ? error : new EditorialProviderError('network')
        onAttempt?.({
          provider: provider.name, attempt, result: failure.code, elapsedMs: elapsedMs(),
          ...(failure.status !== undefined && { status: failure.status }),
        })
        if (failure.code === 'invalid-input') throw failure
        if (!['temporary', 'rate-limited', 'network', 'timeout'].includes(failure.code) || attempt > retryWaits.length) break
        const wait = Math.max(retryWaits[attempt - 1], failure.retryAfterMs ?? 0)
        if (wait >= deadline - performance.now()) break
        await delay(wait)
        continue
      }
      onAttempt?.({ provider: provider.name, attempt, result: 'success', elapsedMs: elapsedMs() })
      return { value, provider: provider.name }
    }
  }
  throw failure
}

/** 采编请求遇到临时上游故障时最多再试两次，释放失败的响应体再退避。 */
export async function retryEditorialRequest(request: () => Promise<Response>, onRetry?: (status: number, attempt: number) => void) {
  for (const [index, wait] of retryWaits.entries()) {
    const response = await request()
    if (!temporaryStatuses.includes(response.status)) return response
    onRetry?.(response.status, index + 2)
    await response.body?.cancel().catch(() => {})
    await delay(wait)
  }
  return request()
}
