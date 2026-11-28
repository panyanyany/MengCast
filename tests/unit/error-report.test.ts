import { afterEach, beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  vi.stubGlobal('location', { origin: 'https://site.example', pathname: '/checkout/success', search: '?token=private' })
})
afterEach(() => vi.unstubAllGlobals())

/** 核对实际诊断传输参数和脱敏正文，不替换公开地址工具。 */
it('beacon发固定API，页面不带付款query且重复错误只发一次', async () => {
  const beacon = vi.fn((_url: string, _body: string) => true), fetcher = vi.fn()
  vi.stubGlobal('navigator', { sendBeacon: beacon }); vi.stubGlobal('fetch', fetcher)
  const { reportClientError } = await import('../../src/lib/error-report')
  const error = new Error('diagnostic')
  const id = reportClientError(error, 'error')
  expect(id).toMatch(/^[a-f0-9]{12}$/)
  expect(beacon).toHaveBeenCalledExactlyOnceWith('https://api.example/api/client-error', expect.any(String))
  expect(JSON.parse(beacon.mock.calls[0]![1] as string)).toMatchObject({ id, page: 'https://site.example/checkout/success' })
  expect(reportClientError(error, 'error')).toBe(id)
  expect(beacon).toHaveBeenCalledTimes(1); expect(fetcher).not.toHaveBeenCalled()
})

it('beacon拒绝时keepalive请求向API携带跨域凭据', async () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('navigator', { sendBeacon: () => false }); vi.stubGlobal('fetch', fetcher)
  const { reportClientError } = await import('../../src/lib/error-report')
  expect(reportClientError(new Error('fallback'), 'boundary')).toMatch(/^[a-f0-9]{12}$/)
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.example/api/client-error', expect.objectContaining({ method: 'POST', keepalive: true, credentials: 'include' }))
})

it('旧同源相对地址保留，诊断传输失败不制造递归异常', async () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true })
  const fetcher = vi.fn(async () => { throw new Error('diagnostic transport failed') })
  vi.stubGlobal('navigator', {}); vi.stubGlobal('fetch', fetcher)
  const { reportClientError } = await import('../../src/lib/error-report')
  expect(reportClientError(new Error('offline'), 'error')).toMatch(/^[a-f0-9]{12}$/)
  await Promise.resolve()
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/client-error', expect.objectContaining({ credentials: 'same-origin', keepalive: true }))
})

it('静态模式不生成报告编号、不注册后端监听也不请求API', async () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  const beacon = vi.fn(() => true), fetcher = vi.fn(), listener = vi.fn()
  vi.stubGlobal('navigator', { sendBeacon: beacon })
  vi.stubGlobal('fetch', fetcher)
  vi.stubGlobal('window', { addEventListener: listener })
  const { reportClientError, installErrorReporting } = await import('../../src/lib/error-report')
  expect(reportClientError(new Error('static failure'), 'boundary')).toBeNull()
  installErrorReporting()
  expect(beacon).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  expect(listener).not.toHaveBeenCalled()
})
