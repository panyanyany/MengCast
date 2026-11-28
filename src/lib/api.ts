import { ATTRIBUTION_HEADER } from '#/shared/attribution-contract'
import { currentAttributionSignal } from './attribution'
import { publicApiRequest } from './public-configuration'
import type { Generation } from '#/shared/contracts'

export type { PublicUser, ClientConfig, Generation, Order, Subscription, LedgerEntry, ExpiringCredits } from '#/shared/contracts'

// 浏览器端调用 /api/*：统一 JSON 解析与错误码
export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code)
  }
}

// 协议异常保留解析原因，调用方可以区别后端不可用与错误响应格式。
export class ApiProtocolError extends Error {
  readonly code = 'invalid_response'

  constructor(public status: number, cause?: unknown) {
    super('invalid_response', { cause })
    this.name = 'ApiProtocolError'
  }
}

type Options = {
  method?: 'GET' | 'POST' | 'DELETE'
  json?: unknown
  form?: FormData
  // 原样作为请求体发送（如分享封面 JPEG），Content-Type 取 blob.type
  blob?: Blob
  signal?: AbortSignal
}

// 无正文必须显式声明，不能把未解析的响应当成任意业务类型。
export function api(path: string, options: Options & { response: 'empty' }): Promise<void>
export function api<T>(path: string, options?: Options & { response?: 'json' }): Promise<T>
export async function api<T>(path: string, options: Options & { response?: 'json' | 'empty' } = {}): Promise<T | void> {
  const request = publicApiRequest(path)
  const init: RequestInit = {
    method: options.method ?? (options.json !== undefined || options.form || options.blob ? 'POST' : 'GET'),
    credentials: request.credentials,
    signal: options.signal,
  }
  const headers: Record<string, string> = {}
  if (options.form) init.body = options.form
  else if (options.blob) {
    init.body = options.blob
    headers['Content-Type'] = options.blob.type
  } else if (options.json !== undefined) {
    init.body = JSON.stringify(options.json)
    headers['Content-Type'] = 'application/json'
  }
  // 独立API读不到网站host-only Cookie；写请求显式传营销上下文，GET不额外预检。
  if (request.credentials === 'include' && init.method !== 'GET') headers[ATTRIBUTION_HEADER] = currentAttributionSignal()
  if (Object.keys(headers).length) init.headers = headers
  const response = await fetch(request.url, init)
  const json = /^application\/(?:[\w!#$&^_.+-]+\+)?json$/i.test(response.headers.get('Content-Type')?.split(';')[0]?.trim() ?? '')
  // HTTP 失败优先保留状态；代理 HTML 和损坏 JSON 不能掩盖原本的 503。
  if (!response.ok) {
    let data: unknown
    if (json) {
      try {
        data = await response.json()
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
    }
    const fields = typeof data === 'object' && data !== null && !Array.isArray(data) ? data as Record<string, unknown> : {}
    throw new ApiRequestError(response.status, typeof fields.error === 'string' ? fields.error : `http_${response.status}`,
      typeof fields.message === 'string' ? fields.message : undefined)
  }
  if (options.response === 'empty') {
    if ((await response.text()).length !== 0) throw new ApiProtocolError(response.status)
    return
  }
  if (!json || response.status === 204) throw new ApiProtocolError(response.status)
  try {
    return await response.json() as T
  } catch (error) {
    // 只转换确定的语法错误；流中断、取消等异常保留原对象与堆栈。
    if (error instanceof SyntaxError) throw new ApiProtocolError(response.status, error)
    throw error
  }
}

export function errorCode(error: unknown) {
  if (error instanceof ApiRequestError || error instanceof ApiProtocolError) return error.code
  if (error instanceof DOMException && error.name === 'AbortError') return 'aborted'
  return 'network_error'
}

export function isActiveGeneration(g: Generation) {
  return g.status === 'queued' || g.status === 'processing'
}
