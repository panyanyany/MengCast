import { VideoProviderError } from './types'

/** 时限含正文读取；付费 POST 超时仍由持久提交层记为不确定，不能自动再发。 */
export function fetchWithDeadline(input: RequestInfo | URL, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const deadline = AbortSignal.timeout(timeoutMs)
  return fetch(input, { ...init, signal: caller ? AbortSignal.any([caller, deadline]) : deadline })
}

export const providerFetch: typeof fetch = (input, init) => fetchWithDeadline(input, init, 30_000)
// 错误示范：把短 API 的 30 秒预算用于 100 MiB 成片，会中断仍在正常传输的正文。
// 下载最多 5 分钟，低于宿主业务超时；关闭仍由进程 90 秒最终期限约束。
export const outputFetch: typeof fetch = (input, init) => fetchWithDeadline(input, init, 300_000)

/** 成功响应损坏必须暴露；错误页只能按HTTP失败分类，不能冒充空业务结果。 */
export async function providerJson<T>(response: Response, stage: string): Promise<T> {
  try { return await response.json() as T }
  catch (cause) {
    if (!response.ok && cause instanceof SyntaxError) {
      throw new VideoProviderError(`${stage}_${response.status}`, `Provider HTTP ${response.status}: invalid JSON`,
        response.status === 408 || response.status === 429 || response.status >= 500, { cause })
    }
    throw cause
  }
}
