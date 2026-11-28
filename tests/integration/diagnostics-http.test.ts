import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDiagnosticsRoutes } from '../../src/server/routes/diagnostics'
import { diagnosticsRoutes } from '../../src/server/platform/workers-diagnostics-routes'
import { createD1VisitStatsStore, createPostgresVisitStatsStore } from '../../src/server/platform/database/visit-stats-store'
import type { AppContext } from '../../src/server/types'
import { ApiError } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost', visit = '/api/t/visit'
const csp = '/api/csp-report', client = '/api/client-error'
const cspBody = JSON.stringify({ 'csp-report': { 'effective-directive': 'script-src', 'blocked-uri': 'https://example.com/a?token=secret#hidden', 'document-uri': origin+'/page?email=private@example.com' } })
const clientBody = JSON.stringify({ id: 'abcdefgh', kind: 'error', page: origin+'/page?token=secret#hidden', message: 'private@example.com https://example.com/a?token=secret', stack: 'at https://example.com/a?token=secret' })
afterEach(() => vi.restoreAllMocks())
/** 原生存储接真实双库；限流是明确能力替身，宿主不冒称覆盖全app的CSRF。 */
async function setup(backend: BusinessBackend, defaults = false, trusted = false) {
  const h = await createBusinessHarness(backend)
  const native = h.d1 ? createD1VisitStatsStore(h.d1) : createPostgresVisitStatsStore(h.pool!)
  const keys: string[] = [], events: string[] = []
  let allowed = true, limitError: Error | undefined, caught: unknown, original: unknown, stack: string | undefined
  const host = new Hono<AppContext>()
  if (trusted) host.use("*", async (c, next) => {
    Object.defineProperty(c, "env", { get() { throw new Error("Native diagnostics must not read Env") } })
    await next()
  })
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  const limit = async (key: string) => { keys.push(key); events.push('limit'); if (limitError) throw limitError; return allowed }
  host.route('/', defaults ? diagnosticsRoutes : createDiagnosticsRoutes<AppContext>({ limit,
    trustedMetadata: request => trusted ? { clientIp: new URL(request.url).searchParams.get("ip") ?? "127.0.0.1", country: "NZ" }
      : { clientIp: request.headers.get("cf-connecting-ip") ?? "local", country: request.headers.get("cf-ipcountry") },
    store: { async increment(key) {
      events.push('write')
      try { await native.increment(key) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } },
  }))
  const env = defaults ? { DB: h.d1, AUTH_LIMITER: { async limit({ key }: { key: string }) { return { success: await limit(key) } } } } : {}
  const request = (path = visit, body = '{}', headers: Record<string, string> = {}) => host.request(origin+path,
    { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } }, env as unknown as Env)
  return { ...h, request, keys, events, removeLimiter: () => { Reflect.deleteProperty(env, 'AUTH_LIMITER') }, deny: () => { allowed = false }, fail: (error: Error) => { limitError = error }, errors: () => ({ caught, original, stack }) }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生诊断HTTP`, () => {
  it('匿名无EnvDB上报按UTC日原生累加，UTM/T1与XX/设备分类不变', async () => {
    const h = await setup(backend)
    try {
      const day = new Date().toISOString().slice(0, 10)
      for (let i = 0; i < 2; i++) expect((await h.request(visit, JSON.stringify({ touch: { utm_source: ' T1 ', utm_medium: ' EMAIL ' } }), { 'cf-ipcountry': 'XX', 'user-agent': 'iPhone Mobile', 'cf-connecting-ip': '203.0.113.2' })).status).toBe(204)
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([{ day, source: 't1', medium: 'email', country: 'unknown', device: 'mobile', visits: 2 }])
      expect(h.keys).toEqual(['visit:203.0.113.2', 'visit:203.0.113.2']); expect(h.events).toEqual(['limit', 'write', 'limit', 'write'])
    } finally { await h.close() }
  })
  it('坏JSON沿direct/none；缺国家设备unknown，不改为400', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request(visit, '{')).status).toBe(204)
      expect(await h.database.query('SELECT source,medium,country,device,visits FROM visit_stats')).toEqual([{ source: 'direct', medium: 'none', country: 'unknown', device: 'unknown', visits: 1 }])
      expect(h.keys).toEqual(['visit:local'])
    } finally { await h.close() }
  })
  it('gclid优先UTM，T1国家原值与tablet/desktop分别保存', async () => {
    const h = await setup(backend)
    try {
      for (const ua of ['iPad', 'Mozilla/5.0']) expect((await h.request(visit, JSON.stringify({ touch: { gclid: 'click', utm_source: 'T1' } }), { 'cf-ipcountry': ua === 'iPad' ? 'T1' : 'US', 'user-agent': ua })).status).toBe(204)
      expect(await h.database.query('SELECT source,medium,country,device FROM visit_stats ORDER BY device')).toEqual(['desktop', 'tablet'].map(device => ({ source: 'google', medium: 'cpc', country: device === 'tablet' ? 'T1' : 'US', device })))
    } finally { await h.close() }
  })
  it('bot在能力调用和JSON读取前204，不消费限流或写库', async () => {
    const h = await setup(backend)
    try {
      h.fail(new Error('unavailable'))
      expect((await h.request(visit, '{', { 'user-agent': 'Googlebot' })).status).toBe(204)
      expect(h.keys).toEqual([]); expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([])
    } finally { await h.close() }
  })
  it('访问限流拒绝429且零写，依赖故障原对象500不假204', async () => {
    const h = await setup(backend)
    try {
      h.deny(); expect((await h.request()).status).toBe(429)
      const error = new Error('limiter unavailable'); h.fail(error)
      expect((await h.request()).status).toBe(500); expect(h.errors().caught).toBe(error)
      expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([])
    } finally { await h.close() }
  })
  it('真实数据库故障500保原对象stack，不吞为204', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('DROP TABLE visit_stats')
      expect((await h.request()).status).toBe(500)
      const { caught, original, stack } = h.errors()
      expect(caught).toBeInstanceOf(Error); expect(caught).toBe(original); expect((caught as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
  it('CSP/client日志脱敏，允许匿名无Origin且不写访问统计', async () => {
    const h = await setup(backend), warn = vi.spyOn(console, 'warn').mockImplementation(() => {}), error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const [path, body] of [[csp, cspBody], [client, clientBody]]) expect((await h.request(path, body, { 'content-length': String(body!.length) })).status).toBe(204)
      expect(warn).toHaveBeenCalledOnce(); expect(error).toHaveBeenCalledOnce()
      expect(warn.mock.calls[0]![0]).toBe('[csp]'); expect(error.mock.calls[0]![0]).toBe('[client-error]')
      const logs = JSON.stringify([...warn.mock.calls, ...error.mock.calls])
      expect(logs).toContain('script-src'); expect(logs).toContain('id=abcdefgh'); expect(logs).toContain('[email]')
      for (const secret of ['secret', 'private@example.com', 'hidden']) expect(logs).not.toContain(secret)
      expect(h.keys).toEqual(['csp:local', 'client-error:local']); expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([])
    } finally { await h.close() }
  })
  it('诊断报告超限/过大/无效/缺长度受控204丢弃，但限流故障500', async () => {
    const h = await setup(backend), warn = vi.spyOn(console, 'warn').mockImplementation(() => {}), error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const [path, body, max] of [[csp, cspBody, 16384], [client, clientBody, 8192]] as const) {
        expect((await h.request(path, body)).status).toBe(204)
        expect((await h.request(path, body, { 'content-length': String(max+1) })).status).toBe(204)
        expect((await h.request(path, '{', { 'content-length': '1' })).status).toBe(204)
        expect((await h.request(path, '{}', { 'content-length': '2' })).status).toBe(204)
      }
      h.deny()
      for (const [path, body] of [[csp, cspBody], [client, clientBody]]) expect((await h.request(path, body, { 'content-length': String(body!.length) })).status).toBe(204)
      expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled()
      const failure = new Error('limiter unavailable'); h.fail(failure)
      for (const path of [csp, client]) { expect((await h.request(path)).status).toBe(500); expect(h.errors().caught).toBe(failure) }
    } finally { await h.close() }
  })
})
it('默认Workers逐请求真实装配D1和限流，拒绝/故障保原政策', async () => {
  const h = await setup('d1', true)
  try {
    expect((await h.request()).status).toBe(204)
    expect(await h.database.query('SELECT visits FROM visit_stats')).toEqual([{ visits: 1 }])
    h.deny(); expect((await h.request()).status).toBe(429)
    expect((await h.request(csp, cspBody, { 'content-length': String(cspBody.length) })).status).toBe(204)
    const error = new Error('workers limiter unavailable'); h.fail(error)
    for (const path of [visit, csp, client]) { expect((await h.request(path)).status).toBe(500); expect(h.errors().caught).toBe(error); expect((h.errors().caught as Error).stack).toBe(error.stack) }
    expect(await h.database.query('SELECT visits FROM visit_stats')).toEqual([{ visits: 1 }])
  } finally { await h.close() }
})

/** 缺少必需 binding 是配置故障，不能把诊断请求假装处理成功。 */
it('默认Workers缺少限流器时503，bot仍提前204且没有统计或日志', async () => {
  const h = await setup('d1', true)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    h.removeLimiter()
    expect((await h.request(visit, '{', { 'user-agent': 'Googlebot' })).status).toBe(204)
    for (const [path, body] of [[visit, '{}'], [csp, cspBody], [client, clientBody]]) {
      const response = await h.request(path, body, { 'content-length': String(body!.length) })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'server_misconfigured' })
    }
    expect(h.keys).toEqual([])
    expect(await h.database.query('SELECT * FROM visit_stats')).toEqual([])
    expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled()
  } finally { await h.close() }
})

/** 宿主fixture按请求提供元数据，伪造CF与代理头不能改变限流主体和国家。 */
for (const backend of ['d1', 'postgres'] as const) it(`${backend}诊断来源只采用逐请求宿主元数据`, async () => {
  const h = await setup(backend, false, true)
  try {
    const headers = { 'cf-connecting-ip': '198.51.100.99', 'cf-ipcountry': 'US', 'x-forwarded-for': '198.51.100.88' }
    for (const ip of ['192.0.2.1', '192.0.2.2']) {
      expect((await h.request(`${visit}?ip=${ip}`, '{}', headers)).status).toBe(204)
    }
    expect(h.keys).toEqual(['visit:192.0.2.1', 'visit:192.0.2.2'])
    expect(await h.database.query('SELECT country,visits FROM visit_stats')).toEqual([{ country: 'NZ', visits: 2 }])
    expect((await h.request(`${csp}?ip=192.0.2.3`, '{}', headers)).status).toBe(204)
    expect((await h.request(`${client}?ip=192.0.2.4`, '{}', headers)).status).toBe(204)
    expect(h.keys.slice(2)).toEqual(['csp:192.0.2.3', 'client-error:192.0.2.4'])
  } finally { await h.close() }
})
