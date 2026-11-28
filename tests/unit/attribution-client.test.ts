import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { captureAttribution, applyAttributionConsent } from '../../src/lib/attribution'
import { api } from '../../src/lib/api'

const encoded = Buffer.from(JSON.stringify({ first: { utm_source: 'newsletter', utm_medium: 'email' }, last: { utm_source: 'partner' } })).toString('base64url')
let cookie: string, storage: Map<string, string>
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(() => {
  cookie = `vt_attr=${encoded}`; storage = new Map()
  const document = { referrer: '' }
  Object.defineProperty(document, 'cookie', { get: () => cookie, set: (value: string) => {
    cookie = value.includes('Max-Age=0') ? '' : value.split(';')[0]!
  } })
  vi.stubGlobal('document', document); vi.stubGlobal('window', {})
  vi.stubGlobal('location', new URL('https://site.example/pricing?utm_source=landing&token=private'))
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) })
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null })
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  fetcher = vi.fn<typeof fetch>(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => vi.unstubAllGlobals())

it('独立API写请求显式携带归因，读请求不新增预检字段', async () => {
  await api('/api/checkout', { json: { packageId: 'starter' } })
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.example/api/checkout')
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-VT-Attribution': encoded })
  await api('/api/me')
  expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).has('X-VT-Attribution')).toBe(false)
})

it('拒绝或撤回同意明确传none，不能回退旧API cookie', async () => {
  storage.set('consent.analytics', 'denied')
  captureAttribution(true)
  expect(cookie).toBe('')
  await api('/api/checkout', { json: {} })
  expect(new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers).get('X-VT-Attribution')).toBe('none')
  applyAttributionConsent('granted')
  expect(cookie).toMatch(/^vt_attr=/)
  applyAttributionConsent('denied')
  expect(cookie).toBe('')
  await api('/api/checkout', { json: {} })
  expect(new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers).get('X-VT-Attribution')).toBe('none')
})

it('匿名访问到固定API且会话内去重，不把付款query当landing', () => {
  cookie = ''
  captureAttribution(false); captureAttribution(false)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.example/api/t/visit')
  expect(fetcher.mock.calls[0]?.[1]?.credentials).toBe('include')
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).touch.landing).toBe('/pricing')
})

it('旧同源写请求保原cookie协议，不额外加归因header', async () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true })
  await api('/api/checkout', { json: {} })
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has('X-VT-Attribution')).toBe(false)
})
