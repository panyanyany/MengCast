import { limitedBody } from './editorial-http.ts'
import { callEditorialProviders, editorialHttpError, EditorialProviderError, type EditorialProviderOptions } from './editorial-retry.ts'

export type EditorialModel = (system: string, input: unknown) => Promise<unknown>
export type EditorialModelConfig = { apiBase: string; model: string; apiKey: string }

/** 仅接受公网 HTTPS 或本机回环 HTTP 接口地址，拒绝凭据、查询参数与片段。 */
export function parseEditorialEndpoint(apiBase: string): URL | undefined {
  const trimmed = apiBase.trim()
  if (!trimmed || trimmed.length > 320) return undefined
  const endpoint = URL.parse(trimmed)
  const local = endpoint && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  if (!endpoint || (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    return undefined
  }
  return endpoint
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
}

/** 绑定独立的文本配置，避免把配音或生成视频的凭据发给文本服务。 */
export function createEditorialModel(
  config: EditorialModelConfig,
  fetcher: typeof fetch = fetch,
  options?: { fallbacks?: readonly EditorialModelConfig[]; onAttempt?: EditorialProviderOptions['onAttempt'] },
): EditorialModel {
  const configs = [config, ...(options?.fallbacks ?? [])]
  return async (system, input) => {
    const providers = configs.map(({ apiBase, model, apiKey }, index) => ({
      name: index === 0 ? 'text-model' : 'text-model-fallback-' + index,
      async request(signal: AbortSignal) {
        const endpoint = parseEditorialEndpoint(apiBase)
        if (!endpoint || !apiKey.trim() || !model.trim()) {
          throw new EditorialProviderError('credentials')
        }
        const basePath = endpoint.pathname.replace(/\/+$/, '') || '/v1'
        endpoint.pathname = basePath + '/chat/completions'
        const response = await fetcher(endpoint.href, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + apiKey.trim(), 'content-type': 'application/json' },
          redirect: 'error',
          signal,
          body: JSON.stringify({
            model: model.trim(), response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
          }),
        })
        if (!response.ok) {
          const failure = editorialHttpError(response)
          await response.body?.cancel().catch(() => {})
          throw failure
        }
        return readModelResponse(response)
      },
    }))
    try {
      // 长上下文的串联单编排、审稿与修订单次耗时常超过 45 秒，放宽单次与总超时避免中途掐断。
      const outcome = await callEditorialProviders(providers, {
        timeoutMs: 180_000, attemptTimeoutMs: configs.length > 1 ? 45_000 : 90_000, onAttempt: options?.onAttempt,
      })
      return outcome.value
    } catch (error) {
      if (error instanceof EditorialProviderError) {
        if (error.status !== undefined) throw new Error('文本服务返回 HTTP ' + error.status + '。', { cause: error })
        if (error.code === 'credentials') throw new Error('文本服务配置无效。', { cause: error })
        if (error.code === 'invalid-response') throw new Error('文本服务没有返回可用的 JSON。', { cause: error })
        throw new Error('文本服务连接失败或超时。', { cause: error })
      }
      // eslint-disable-next-line preserve-caught-error -- 未分类的异常可能包含不属于诊断的上游内容。
      throw new Error('文本服务连接失败或超时。')
    }
  }
}

/** 在当前供应商内解析只读模型结果，限制最大响应体积并只传播安全分类。 */
async function readModelResponse(response: Response) {
  try {
    const raw = (await limitedBody(response, 2_097_152)).toString('utf8')
    const payload = asRecord(JSON.parse(raw))
    const choices = payload?.choices
    const message = Array.isArray(choices) ? asRecord(asRecord(choices[0])?.message) : undefined
    if (typeof message?.content === 'string') {
      // 有些兼容中转会给 JSON 加上单层 Markdown 围栏，仍由后续步骤校验结构。
      const text = message.content.trim()
      const wrapped = /^```(?:json)?\s*\r?\n([\s\S]+?)\r?\n```$/i.exec(text)
      return JSON.parse(wrapped?.[1] ?? text) as unknown
    }
  } catch {
    // 模型响应可能携带外部原始内容，异常中只保留固定诊断。
  }
  throw new EditorialProviderError('invalid-response')
}
