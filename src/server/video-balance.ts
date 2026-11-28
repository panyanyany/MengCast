import { cleanSecret } from './util'
import { activeVideoProviderId } from './video'
import type { VideoConfiguration } from './video'

export type VideoBalanceConfiguration = Pick<VideoConfiguration,
  'APP_ENV' | 'VIDEO_PROVIDER' | 'FAL_KEY' | 'YIR_API_KEY' | 'NANOAPI_API_KEY'>

// 视频服务商余额查询：后台“测试连接”（probes.ts）和 Cron 的主动余额告警（alerts.ts）共用。
// 只发一次只读 GET，不回显密钥；各种失败情形用 status 区分，由调用方决定怎么说。

export interface VideoBalance {
  provider: string
  amount: number
  currency: string
}

export type BalanceQuery =
  | { status: 'mock' }
  | { status: 'no_key'; keyName: string }
  | { status: 'unauthorized'; keyName: string }
  // 只有 fal：Key 有效但权限范围不含 billing:usage:read
  | { status: 'forbidden'; keyName: string }
  | { status: 'http'; code: number }
  | { status: 'unreadable' }
  | ({ status: 'ok' } & VideoBalance)

function readBalance(provider: string, amount: unknown, currency: unknown): BalanceQuery {
  const value = Number(amount)
  return Number.isFinite(value) ? { status: 'ok', provider, amount: value, currency: String(currency ?? 'USD') } : { status: 'unreadable' }
}

/** 余额查询只接收普通配置；宿主可显式提供传输，默认保持Workers的fetch协议。 */
export async function queryVideoBalance(env: VideoBalanceConfiguration, transport: typeof fetch = fetch): Promise<BalanceQuery> {
  const id = activeVideoProviderId(env)
  if (id === 'mock') return { status: 'mock' }
  if (id === 'fal') {
    const key = cleanSecret(env.FAL_KEY)
    if (!key) return { status: 'no_key', keyName: 'FAL_KEY' }
    const response = await transport('https://api.fal.ai/v1/account/billing?expand=credits', { headers: { Authorization: `Key ${key}` } })
    if (response.status === 401) return { status: 'unauthorized', keyName: 'FAL_KEY' }
    if (response.status === 403) return { status: 'forbidden', keyName: 'FAL_KEY' }
    if (!response.ok) return { status: 'http', code: response.status }
    const body = (await response.json()) as { credits?: { current_balance?: unknown; currency?: unknown } } | null
    return readBalance('fal', body?.credits?.current_balance, body?.credits?.currency)
  }
  if (id === 'nanoapi') {
    const key = cleanSecret(env.NANOAPI_API_KEY)
    if (!key) return { status: 'no_key', keyName: 'NANOAPI_API_KEY' }
    const response = await transport('https://api.nanoapi.ai/v1/balance', { headers: { Authorization: `Bearer ${key}` } })
    if (response.status === 401) return { status: 'unauthorized', keyName: 'NANOAPI_API_KEY' }
    if (!response.ok) return { status: 'http', code: response.status }
    const body = (await response.json()) as { data?: { available?: unknown; currency?: unknown } } | null
    return readBalance('NanoAPI', body?.data?.available, body?.data?.currency)
  }
  const key = cleanSecret(env.YIR_API_KEY)
  if (!key) return { status: 'no_key', keyName: 'YIR_API_KEY' }
  const response = await transport('https://gateway.yir.ai/v1/balance', { headers: { Authorization: `Bearer ${key}` } })
  if (response.status === 401) return { status: 'unauthorized', keyName: 'YIR_API_KEY' }
  if (!response.ok) return { status: 'http', code: response.status }
  const body = (await response.json()) as { available_amount?: unknown; currency?: unknown } | null
  return readBalance('yir', body?.available_amount, body?.currency)
}

// 查到余额返回 { provider, amount, currency }；mock、没配 Key、Key 无效、没权限或读不到时返回 null。
// 网络错误与坏JSON原样抛出，由调用方记录原始堆栈。
export async function fetchVideoBalance(env: VideoBalanceConfiguration, transport: typeof fetch = fetch): Promise<VideoBalance | null> {
  const result = await queryVideoBalance(env, transport)
  if (result.status === 'http') throw new Error(`video balance HTTP ${result.code}`)
  return result.status === 'ok' ? { provider: result.provider, amount: result.amount, currency: result.currency } : null
}
