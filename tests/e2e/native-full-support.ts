import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { once } from 'node:events'
import Redis from 'ioredis'
import { RESEND_ENDPOINT } from '../../src/server/resend'

export const NATIVE_BROWSER_RESEND_KEY = 'isolated-native-browser-mail-key'

/** 旧用例的Node控制请求可访问真实API；浏览器自身不能借测试控制代理绕过双来源。 */
export function createNativeBrowserControlHandler(application: (request: Request) => Promise<Response>, apiOrigin: string, transport: typeof fetch = fetch) {
  const api = new URL(apiOrigin)
  if (api.protocol !== 'http:' || api.hostname !== '127.0.0.1' || !api.port || api.pathname !== '/' || api.search || api.hash || api.username || api.password) throw new Error('Invalid isolated native browser API')
  return async (request: Request) => {
    const url = new URL(request.url)
    if (!/^\/(?:api|media|s)\//.test(url.pathname) || request.headers.has('sec-fetch-mode')) return application(request)
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length']) headers.delete(name)
    const init: RequestInit & { duplex: 'half' } = { method: request.method, headers, body: request.body === null ? null : await request.arrayBuffer(),
      redirect: 'manual', signal: request.signal, duplex: 'half' }
    return transport(new URL(url.pathname + url.search, api), init)
  }
}

/** 实际HTTP邮件协议端点只使用合成凭据；生产mailer照常编码请求、处理响应和落发件箱。 */
export async function openNativeBrowserMailFixture(base: typeof fetch = fetch) {
  let accepted = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/emails' || request.headers.authorization !== `Bearer ${NATIVE_BROWSER_RESEND_KEY}`) {
      request.resume(); response.writeHead(401, { 'content-type': 'application/json' }); response.end('{"name":"unauthorized"}'); return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    let body: unknown
    try { body = JSON.parse(Buffer.concat(chunks).toString()) } catch { response.writeHead(400); response.end('{"name":"invalid_json"}'); return }
    if (!body || typeof body !== 'object' || !('subject' in body) || typeof body.subject !== 'string' || !('from' in body) || typeof body.from !== 'string'
      || !('to' in body) || !Array.isArray(body.to) || body.to.length < 1 || body.to.some(value => typeof value !== 'string')) {
      response.writeHead(400); response.end('{"name":"invalid_body"}'); return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: `native-browser-mail-${++accepted}` }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing isolated mail fixture port')
  const endpoint = new URL(`http://127.0.0.1:${address.port}/emails`)
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url)
    const target = url.href === RESEND_ENDPOINT ? endpoint : url
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('Native browser fixture forbids external transport')
    // 测试请求使用可重放字节，避免Node在401响应时重试不可重放流；不自动跟随重定向。
    const forwarded: RequestInit & { duplex: 'half' } = { method: request.method, headers: request.headers,
      body: request.body === null ? null : await request.arrayBuffer(), signal: request.signal, redirect: 'manual', duplex: 'half' }
    return base(target, forwarded)
  }
  return { transport, accepted: () => accepted, async close() {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections(); await closed
  } }
}

/** 宿主完全排空后只删本次随机project的键；禁止FLUSH或跨项目通配。 */
export async function cleanupNativeBrowserRedis(redisUrl: string, project: string) {
  if (!/^browser-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(project)) throw new Error('Invalid isolated browser project')
  const redis = new Redis(redisUrl, { lazyConnect: true, connectTimeout: 1000, commandTimeout: 1000, maxRetriesPerRequest: 1, enableOfflineQueue: false })
  redis.on('error', () => { /* 命令失败由await保留；避免EventEmitter覆盖主错误。 */ })
  try {
    await redis.connect()
    for (const pattern of [`video-${project}:*`, `app:${Buffer.from(project).toString('base64url')}:*`, `rate:${encodeURIComponent(project)}:*`]) {
      let cursor = '0'
      do {
        const result = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
        cursor = result[0]
        if (result[1].length) await redis.del(...result[1])
      } while (cursor !== '0')
    }
  } finally { redis.disconnect() }
}

/** 构建时独占网站/API端口；探针连接不能阻塞后续release。 */
export async function reserveNativeBrowserPort(port = 0) {
  const server = createNetServer(socket => socket.destroy()); server.listen(port, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing isolated browser port')
  let closing: Promise<void> | undefined
  return { port: address.port, close: () => closing ??= new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
}
