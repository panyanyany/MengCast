import { Hono } from 'hono'
import type Redis from 'ioredis'
import { ReplyError } from 'ioredis'
import { afterEach, expect, it, vi } from 'vitest'
import { installHttpSecurity } from '../../src/server/http-application'
import type { HttpAppContext } from '../../src/server/http-context'
import { RedisUnavailableError } from '../../src/server/platform/redis-api'
import { createRedisCache, redisCachePrefix } from '../../src/server/platform/redis-cache'
import { getSettings } from '../../src/server/settings'

const website = 'https://website.example', api = 'https://api.example'
afterEach(() => vi.restoreAllMocks())

/** 真实设置读取和Redis缓存键走到共用HTTP边界；只注入GET故障，不伪造整套生成API。 */
function setup(failure: Error) {
  const get = vi.fn(async () => { throw failure })
  const cache = createRedisCache({ run: async command => command({ get } as unknown as Redis), close: async () => {} }, 'owned-http')
  const readSnapshot = vi.fn(async () => ({ revision: '1', rawRows: [] }))
  const store = { readRevision: async () => '1', readSnapshot, loadRows: async () => [], listOverrides: async () => [] }
  const app = new Hono<HttpAppContext>()
  installHttpSecurity(app, { trustedOrigins: [website, api], readSession: async () => null })
  app.post('/api/generations', async c => { await getSettings({ cache, store }); return c.json({ created: true }, 201) })
  app.get('/api/settings', async c => c.json(await getSettings({ cache, store })))
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  return { app, get, readSnapshot, logged }
}
it('设置GET已分类Redis断连返回503，原cause/stack交日志且可信CORS保留', async () => {
  const cause = new Error('private connection detail'), failure = new RedisUnavailableError(cause)
  const stack = failure.stack, f = setup(failure)
  const response = await f.app.request(api + '/api/generations', { method: 'POST', headers: { origin: website } })
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ error: 'internal_error' })
  expect(response.headers.get('access-control-allow-origin')).toBe(website)
  expect(response.headers.get('access-control-allow-credentials')).toBe('true')
  expect(f.get).toHaveBeenCalledWith(redisCachePrefix('owned-http', 'cache') + Buffer.from('settings:v2:1').toString('base64url'))
  expect(f.readSnapshot).not.toHaveBeenCalled()
  expect(f.logged).toHaveBeenCalledWith(failure)
  expect(f.logged.mock.calls[0]![0]).toBe(failure)
  expect(failure.cause).toBe(cause); expect(failure.stack).toBe(stack)
})
it.each([
  new Error('Connection is closed.', { cause: new Error('private program cause') }),
  new ReplyError('WRONGTYPE private protocol detail'),
  Object.assign(new Error('Redis unavailable'), { name: 'RedisUnavailableError' }),
])('未分类程序/协议错误不按文本或name误判为503：%s', async failure => {
  const f = setup(failure), stack = failure.stack
  const response = await f.app.request(api + '/api/generations', { method: 'POST', headers: { origin: website } })
  expect(response.status).toBe(500); expect(await response.json()).toEqual({ error: 'internal_error' })
  expect(response.headers.get('access-control-allow-origin')).toBe(website)
  expect(f.logged).toHaveBeenCalledWith(failure); expect(failure.stack).toBe(stack)
})
it('依赖503不向外部来源开放CORS，也不泄露内部cause', async () => {
  const f = setup(new RedisUnavailableError(new Error('private redis cause')))
  const response = await f.app.request(api + '/api/settings', { headers: { origin: 'https://outside.example' } })
  expect(response.status).toBe(503); expect(response.headers.has('access-control-allow-origin')).toBe(false)
  expect(await response.text()).toBe('{"error":"internal_error"}')
})
