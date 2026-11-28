import { expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { createNativeUmami } from '../../src/server/platform/native-umami'

const configuration = { APP_ENV: 'production', UMAMI_ORIGIN: 'https://analytics.private.example' }
const site = 'https://site.example'
/** 真Hono请求与共享代理，仅隔离明确的统计实例transport，不伪造数据库或Env。 */
function fixture() {
  let clientIp: string | null = '203.0.113.10'
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response('opaque upstream result', { status: 202,
    headers: { 'content-type': 'application/octet-stream', 'set-cookie': 'upstream-private' } }))
  const proxy = createNativeUmami(configuration, site, { trustedClientIp: () => clientIp, transport })
  const app = new Hono()
  app.all('/s/*', async c => await proxy(c.req.raw) ?? c.notFound())
  return { transport, app, setIp(value: string | null) { clientIp = value } }
}
it('固定网站预检有精确Vary和有限headers，恶意/missing Origin零上游调用', async () => {
  const { app, transport } = fixture()
  const valid = await app.request('https://api.example/s/api/send', { method: 'OPTIONS', headers: {
    origin: site, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-umami-cache' } })
  expect(valid.status).toBe(204)
  expect(valid.headers.get('access-control-allow-origin')).toBe(site)
  expect(valid.headers.get('vary')).toBe('Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  expect(valid.headers.get('access-control-allow-credentials')).toBeNull()
  for (const origin of ['https://outside.example', 'null', '']) {
    const response = await app.request('https://api.example/s/api/send', { method: 'POST', headers: { origin }, body: '{}' })
    expect(response.status).toBe(403); expect(response.headers.get('access-control-allow-origin')).toBeNull()
  }
  const denied = await app.request('https://api.example/s/api/send', { method: 'OPTIONS', headers: {
    origin: site, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' } })
  expect(denied.status).toBe(403)
  expect(transport).not.toHaveBeenCalled()
})
it('POST保不透明响应与真实代理正文，可信metadata胜伪CF，null也不回退且不带会话', async () => {
  const { app, transport, setIp } = fixture()
  const send = () => app.request('https://api.example/s/api/send', { method: 'POST', headers: {
    origin: site, 'content-type': 'application/json', cookie: 'sid=private', authorization: 'private',
    'CF-Connecting-IP': '198.51.100.99', 'x-umami-cache': 'visitor-cache' },
  body: JSON.stringify({ type: 'event', payload: { url: 'https://site.example/pricing', ip: '198.51.100.88', name: 'view' } }) })
  const response = await send()
  expect(response.status).toBe(202); expect(await response.text()).toBe('opaque upstream result')
  expect(response.headers.get('content-type')).toBe('application/octet-stream')
  expect(response.headers.get('access-control-allow-origin')).toBe(site)
  expect(response.headers.get('vary')).toBe('Origin')
  expect(response.headers.get('access-control-allow-credentials')).toBeNull()
  expect(response.headers.get('set-cookie')).toBeNull()
  const [url, init] = transport.mock.calls[0]!
  expect(url).toBe('https://analytics.private.example/api/send')
  expect(JSON.parse(String(init?.body))).toEqual({ type: 'event', payload: { url: 'https://site.example/pricing', ip: '203.0.113.10', name: 'view' } })
  const headers = new Headers(init?.headers)
  expect(headers.get('cookie')).toBeNull(); expect(headers.get('authorization')).toBeNull()
  expect(headers.get('x-umami-cache')).toBe('visitor-cache')
  setIp(null); await send()
  expect(JSON.parse(String(transport.mock.calls[1]?.[1]?.body)).payload).not.toHaveProperty('ip')
})
it('script沿共享代理真实body，未知/s不匹配且请求错误响应仍让固定网站读到', async () => {
  const { app, transport } = fixture()
  const script = await app.request('https://api.example/s/script.js')
  expect(script.status).toBe(200); expect(await script.text()).toBe('opaque upstream result')
  expect(transport.mock.calls[0]?.[0]).toBe('https://analytics.private.example/script.js')
  expect((await app.request('https://api.example/s/unknown')).status).toBe(404)
  const invalid = await app.request('https://api.example/s/api/send', { method: 'POST', headers: { origin: site }, body: 'invalid-json' })
  expect(invalid.status).toBe(400); expect(invalid.headers.get('access-control-allow-origin')).toBe(site)
  expect(transport).toHaveBeenCalledTimes(1)
})
