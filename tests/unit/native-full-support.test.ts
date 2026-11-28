import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { once } from 'node:events'
import { RESEND_ENDPOINT } from '../../src/server/resend'
import { reserveNativeBrowserPort, cleanupNativeBrowserRedis, createNativeBrowserControlHandler, NATIVE_BROWSER_RESEND_KEY, openNativeBrowserMailFixture } from '../e2e/native-full-support'

/** Node控制代理只适配现有测试控制请求，不给浏览器提供额外生产入口。 */
describe('native full browser control boundary', () => {
  it('固定API目标，保留写入来源/cookie/body并手工处理跳转', async () => {
    const application = vi.fn(async () => new Response('website'))
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      expect(request.url).toBe('http://127.0.0.1:39177/api/orders?limit=2')
      expect(request.headers.get('origin')).toBe('http://127.0.0.1:39176')
      expect(request.headers.get('cookie')).toBe('session=owned')
      expect(request.headers.has('host')).toBe(false)
      expect(request.redirect).toBe('manual')
      expect(await request.text()).toBe('{"paid":false}')
      return new Response(null, { status: 302, headers: { location: '/next', 'set-cookie': 'session=next; HttpOnly' } })
    })
    const handle = createNativeBrowserControlHandler(application, 'http://127.0.0.1:39177', transport)
    const response = await handle(new Request('http://127.0.0.1:39176/api/orders?limit=2', {
      method: 'POST', body: '{"paid":false}', headers: { origin: 'http://127.0.0.1:39176', cookie: 'session=owned', host: 'attacker.test' },
    }))
    expect(response.status).toBe(302)
    expect(response.headers.get('set-cookie')).toBe('session=next; HttpOnly')
    expect(application).not.toHaveBeenCalled()
    expect(transport).toHaveBeenCalledOnce()
  })

  it('浏览器请求和非控制路径始终交给有限网站路由', async () => {
    const application = vi.fn(async () => new Response(null, { status: 404 }))
    const transport = vi.fn<typeof fetch>()
    const handle = createNativeBrowserControlHandler(application, 'http://127.0.0.1:39177', transport)
    for (const request of [new Request('http://127.0.0.1:39176/api/me', { headers: { 'sec-fetch-mode': 'cors' } }),
      new Request('http://127.0.0.1:39176/i/ABCDEFGH'), new Request('http://127.0.0.1:39176/not-api/me')]) {
      expect((await handle(request)).status).toBe(404)
    }
    expect(application).toHaveBeenCalledTimes(3)
    expect(transport).not.toHaveBeenCalled()
  })

  it('拒绝外部或带额外目标的API配置，未知运输错误保同一对象', async () => {
    for (const target of ['https://example.com', 'http://localhost:1234', 'http://127.0.0.1:1234/path',
      'http://user:pass@127.0.0.1:1234', 'http://127.0.0.1:1234/?next=x']) {
      expect(() => createNativeBrowserControlHandler(async () => new Response(), target)).toThrow('Invalid isolated')
    }
    const failure = new Error('owned transport failure')
    const handle = createNativeBrowserControlHandler(async () => new Response(), 'http://127.0.0.1:39177', async () => { throw failure })
    await expect(handle(new Request('http://127.0.0.1:39176/api/me'))).rejects.toBe(failure)
  })
})

it('原生邮件沿真实本机HTTP协议验证合成凭据，阻止外部运输', async () => {
  const fixture = await openNativeBrowserMailFixture()
  try {
    const valid = { method: 'POST', headers: { authorization: `Bearer ${NATIVE_BROWSER_RESEND_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'fixture@example.com', to: ['recipient@example.com'], subject: 'fixture' }) }
    const response = await fixture.transport(RESEND_ENDPOINT, valid)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: 'native-browser-mail-1' })
    expect((await fixture.transport(RESEND_ENDPOINT, { ...valid, headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    expect((await fixture.transport(RESEND_ENDPOINT, { ...valid, body: '{}' })).status).toBe(400)
    expect(fixture.accepted()).toBe(1)
    await expect(fixture.transport('https://external.example/private')).rejects.toThrow('forbids external transport')
  } finally { await fixture.close() }
})

it('Redis清理在连接前拒绝共享项目或通配符', async () => {
  for (const project of ['shared', 'browser-*', 'browser-------------------------------------'])
    await expect(cleanupNativeBrowserRedis('redis://127.0.0.1:1', project)).rejects.toThrow('Invalid isolated browser project')
})

it('Node控制POST真实TCP收到401时保留拒绝响应，不触发不可重放流错误', async () => {
  const server = createServer((request, response) => {
    request.resume()
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end('{"error":"unauthorized"}')
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing control fixture address')
  try {
    const handle = createNativeBrowserControlHandler(async () => new Response(null, { status: 404 }), `http://127.0.0.1:${address.port}`)
    const response = await handle(new Request('http://127.0.0.1:39176/api/redeem', { method: 'POST', body: '{"code":"unused"}' }))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'unauthorized' })
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections(); await closed
  }
})

it('预留端口收到真实readiness连接后仍能立即释放并重绑', async () => {
  const reserved = await reserveNativeBrowserPort()
  const probe = createConnection(reserved.port, '127.0.0.1')
  probe.on('error', () => { /* 预留监听主动拒绝探针，不把预期ECONNRESET变成未处理事件。 */ })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await once(probe, 'connect')
    await Promise.race([reserved.close(), new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('Port release blocked by readiness connection')), 1000)
    })])
    const replacement = createServer()
    replacement.listen(reserved.port, '127.0.0.1'); await once(replacement, 'listening')
    await new Promise<void>((resolve, reject) => replacement.close(error => error ? reject(error) : resolve()))
  } finally {
    if (deadline) clearTimeout(deadline)
    probe.destroy(); await reserved.close()
  }
})
