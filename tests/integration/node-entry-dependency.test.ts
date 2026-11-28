import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { request } from 'node:http'
import type { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'

/** 门闩只控制生产者；所有等待均有界，避免能力缺失拖住测试进程。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Node HTTP capability observation timed out')), 3000)
    })])
  } finally { clearTimeout(timer) }
}

/** 只监听自有随机端口；finally等待全部自有socket真实关闭，不借用项目服务。 */
async function withServer(app: Hono, run: (url: URL) => Promise<void>) {
  const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false })
  const sockets = new Set<Socket>()
  const closed: Promise<void>[] = []
  server.on('connection', socket => {
    sockets.add(socket)
    closed.push(new Promise(resolve => socket.once('close', () => { sockets.delete(socket); resolve() })))
  })
  try {
    await bounded(new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    }))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected isolated TCP listener')
    await run(new URL(`http://127.0.0.1:${address.port}`))
  } finally {
    const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const socket of sockets) socket.destroy()
    await bounded(Promise.all([stopped, ...closed]))
    expect(sockets.size).toBe(0)
    expect(server.listening).toBe(false)
  }
}

/** 原生HTTP客户端避免共享fetch连接池；错误保持原对象并显式销毁本请求。 */
async function exchange(url: URL, method = 'GET', chunks: string[] = []) {
  return bounded(new Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(url, { method, agent: false }, res => {
      const body: Buffer[] = []
      res.on('data', chunk => body.push(Buffer.from(chunk)))
      res.once('error', reject)
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(body).toString() }))
    })
    req.once('error', reject)
    for (const chunk of chunks) req.write(chunk)
    req.end()
  }))
}

describe('成熟Node HTTP桥真实功能探针', () => {
  it('实际POST多块字节进入Web Request，响应状态及头保持，HEAD无正文', async () => {
    const app = new Hono()
    app.post('/echo', async c => {
      expect(c.req.raw).toBeInstanceOf(Request)
      return new Response(await c.req.raw.text(), { status: 201, headers: { 'x-probe': 'stream-input' } })
    })
    app.get('/head', () => new Response('body-must-not-leak', { headers: { 'x-probe': 'head' } }))
    await withServer(app, async base => {
      const post = await exchange(new URL('/echo', base), 'POST', ['第一块', '-second-', 'third'])
      expect(post).toMatchObject({ status: 201, headers: { 'x-probe': 'stream-input' }, body: '第一块-second-third' })
      const head = await exchange(new URL('/head', base), 'HEAD')
      expect(head).toMatchObject({ status: 200, headers: { 'x-probe': 'head' }, body: '' })
    })
  })

  it('生产者尚未结束时首块到达，客户端断连实际取消响应流并中止Request', async () => {
    const app = new Hono(), cancelled = deferred<void>(), aborted = deferred<void>(), release = deferred<void>()
    let completed = false
    app.get('/stream', c => {
      c.req.raw.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('first-chunk')) },
        async pull(controller) {
          await release.promise
          if (!completed) { completed = true; controller.close() }
        },
        cancel() { completed = true; cancelled.resolve(); release.resolve() },
      }), { headers: { 'content-type': 'application/octet-stream' } })
    })
    try {
      await withServer(app, async base => {
        await bounded(new Promise<void>((resolve, reject) => {
          const req = request(new URL('/stream', base), { agent: false }, res => {
            res.once('data', chunk => {
              try {
                expect(chunk.toString()).toBe('first-chunk')
                expect(completed).toBe(false)
                res.destroy(); req.destroy(); resolve()
              } catch (error) { reject(error) }
            })
            res.on('error', () => { /* 主动断连的客户端错误不代表服务端取消已发生。 */ })
          })
          req.once('error', reject); req.end()
        }))
        // 分别观测两条真实传播链，不能以客户端destroy调用替代服务端取消。
        await bounded(cancelled.promise)
        await bounded(aborted.promise)
      })
    } finally { release.resolve() }
  })
})
