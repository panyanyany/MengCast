import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { handleUmamiProxy, type UmamiConfiguration } from '../../src/server/umami'

/** 同一宿主函数按实际Request取可信IP，观察真实HTTP而非只spy transport。 */
it('原生同router两Request可信IP/null隔离，原请求头/正文/响应协议保留', async () => {
  const captures: { path: string | undefined; headers: import('node:http').IncomingHttpHeaders; body: string }[] = []
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    captures.push({ path: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() })
    response.writeHead(request.url === '/script.js' ? 200 : 202, { 'Content-Type': request.url === '/script.js' ? 'text/javascript' : 'application/json', Server: 'private-upstream', Connection: 'close' })
    response.end(request.url === '/script.js' ? 'console.log(1)' : '{"cache":"actual"}')
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  const origin = `http://127.0.0.1:${address.port}`
  const config: UmamiConfiguration = { APP_ENV: 'production', UMAMI_ORIGIN: origin }
  for (const key of ['DB', 'KV', 'R2']) Object.defineProperty(config, key, { get() { throw new Error('Unexpected Env binding') } })
  const metadata = new WeakMap<Request, string | null>()
  let trustedReads = 0
  const deps = { trustedClientIp(request: Request) {
    trustedReads++
    if (!metadata.has(request)) throw new Error('Missing request identity')
    return metadata.get(request) ?? null
  }, transport: (async (url, init) => {
    const target = new URL(String(url))
    if (target.origin !== origin || !['/api/send', '/script.js'].includes(target.pathname)) throw new Error('Unexpected outbound')
    return fetch(url, init)
  }) satisfies typeof fetch }
  const route = (request: Request) => handleUmamiProxy(request, config, deps)
  const request = (label: string, cf: string) => new Request('https://site.example/s/api/send', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': cf, Cookie: 'private', Authorization: 'private', 'User-Agent': 'fixture-agent', 'x-umami-cache': 'fixture-cache' },
    body: JSON.stringify({ type: 'event', payload: { website: 'site', url: '/', name: label, ip: 'spoofed-body' } }) })
  try {
    const local = request('trusted', '198.51.100.20'), anonymous = request('null', '127.0.0.1')
    metadata.set(local, '203.0.113.7'); metadata.set(anonymous, null)
    const responses = await Promise.all([route(local), route(anonymous)])
    for (const response of responses) {
      expect(response?.status).toBe(202); expect(await response?.text()).toBe('{"cache":"actual"}')
      expect(response?.headers.get('Content-Type')).toBe('application/json'); expect(response?.headers.get('Cache-Control')).toBe('no-store')
      expect(response?.headers.get('server')).toBeNull()
    }
    expect(trustedReads).toBe(2); expect(captures).toHaveLength(2)
    const bodies = captures.map(c => JSON.parse(c.body)).sort((a, b) => a.payload.name.localeCompare(b.payload.name))
    expect(bodies).toEqual([
      { type: 'event', payload: { website: 'site', url: '/', name: 'null' } },
      { type: 'event', payload: { website: 'site', url: '/', name: 'trusted', ip: '203.0.113.7' } },
    ])
    for (const c of captures) {
      expect(c.path).toBe('/api/send'); expect(c.headers.cookie).toBeUndefined(); expect(c.headers.authorization).toBeUndefined()
      expect(c.headers['cf-connecting-ip']).toBeUndefined(); expect(c.headers['user-agent']).toBe('fixture-agent'); expect(c.headers['x-umami-cache']).toBe('fixture-cache')
    }
    const script = await route(new Request('https://site.example/s/script.js'))
    expect(script?.status).toBe(200); expect(await script?.text()).toBe('console.log(1)')
    expect(script?.headers.get('Cache-Control')).toBe('public, max-age=86400'); expect(script?.headers.get('X-Robots-Tag')).toBe('noindex')
    expect(script?.headers.get('server')).toBeNull(); expect(trustedReads).toBe(2)
    for (const APP_ENV of ['staging', 'development']) {
      const response = await handleUmamiProxy(request('disabled', 'spoof'), { ...config, APP_ENV }, deps)
      expect(await response?.json()).toEqual({ disabled: true })
    }
    const admin = new Request('https://site.example/s/api/send', { method: 'POST', body: '{"payload":{"url":"/admin/users"}}' })
    metadata.set(admin, null)
    expect((await route(admin))?.status).toBe(202)
    expect(JSON.parse(captures[3]!.body)).toEqual({ payload: { url: '/admin/users' } })
    expect(captures).toHaveLength(4); expect(trustedReads).toBe(3)
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const socket of sockets) socket.destroy()
    await closed
  }
})
