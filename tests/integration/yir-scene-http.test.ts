import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import type { Socket } from 'node:net'
import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import { createYirProvider } from '../../src/server/video/yir'
import { MAX_SCENE_BYTES } from '../../src/server/video/yir-scene'

const identity = `YIR_API_KEY:sha256:${createHash('sha256').update('synthetic-scene').digest('hex')}`
const output = { url: 'https://scene.synthetic/result', mediaType: 'image/png' }
const bytes = Buffer.from([0, 1, 255, 3, 4, 5, 6])
/** 虚拟gateway/CDN只映射本随机监听；所有未明确匹配地址拒绝，不触其它本机项目。 */
async function using(run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const h = await harness()
  try { await run(h) } finally { await h.close() }
}
async function harness() {
  const sockets = new Set<Socket>(), calls: { path: string; method: string; auth?: string }[] = []
  let state = 'succeeded', http = 200, brokenJson = false, drop = false, redirect = false
  let type = 'image/png', downloadStatus = 200, declared: string | undefined = '7', oversized = false, downloadClosed = false
  let amount: unknown = '0.845', billingStatus = 'settled'
  let error: unknown, stack: string | undefined
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    calls.push({ path, method: request.method ?? '', auth: request.headers.authorization })
    response.setHeader('Connection', 'close')
    if (drop) { request.socket.destroy(); return }
    if (path === '/result') {
      if (redirect) { response.writeHead(302, { Location: '/redirected' }); response.end(); return }
      response.statusCode = downloadStatus; response.setHeader('Content-Type', type)
      if (declared !== undefined) response.setHeader('Content-Length', declared)
      if (oversized) {
        const chunk = Buffer.alloc(65536)
        const source = Readable.from((function* () { for (let size = 0; size <= MAX_SCENE_BYTES; size += chunk.length) yield chunk })())
        response.once('close', () => { downloadClosed = true; source.destroy() }); source.pipe(response); return
      }
      response.end(bytes); return
    }
    if (path === '/redirected') { response.setHeader('Content-Type', type); response.end(bytes); return }
    response.statusCode = http; response.setHeader('Content-Type', 'application/json')
    if (brokenJson) { response.end('not-json'); return }
    response.end(JSON.stringify(path.includes('/status?') ? { status: state, error: { code: 'scene_failed', retryable: false } }
      : { id: 'scene /id', status: 'succeeded', result: { availability: 'available', files: [{ url: output.url, media_type: type }] },
        billing: { status: billingStatus, total_charged_by_yir: amount } }))
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing own port')
  const origin = `http://127.0.0.1:${address.port}`
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const gateway = url.origin === 'https://gateway.yir.ai' && (url.pathname === '/v1/jobs/scene%20%2Fid'
      || url.pathname === '/v1/jobs/scene%20%2Fid/status' && url.search === '?wait=0')
    const cdn = url.origin === 'https://scene.synthetic' && url.pathname === '/result' && !url.search
    if ((!gateway && !cdn) || url.hash) throw new Error('Blocked non-harness request')
    try { return await fetch(new URL(url.pathname + url.search, origin), init) }
    catch (failure) { error = failure; stack = failure instanceof Error ? failure.stack : undefined; throw failure }
  }
  const scene = createYirProvider({ SITE_URL: 'https://site.synthetic', YIR_API_KEY: 'synthetic-scene' }, transport).scene
  return { scene, calls, error: () => error, stack: () => stack, downloadClosed: () => downloadClosed,
    billing(value: unknown, status = 'settled') { amount = value; billingStatus = status },
    state(value: string) { state = value }, status(value: number) { http = value }, malformed() { brokenJson = true }, drop() { drop = true },
    download(options: { type?: string; status?: number; declared?: string; chunked?: boolean; oversized?: boolean; redirect?: boolean }) {
      type = options.type ?? 'image/png'; downloadStatus = options.status ?? 200; declared = options.chunked ? undefined : options.declared ?? '7'
      oversized = options.oversized ?? false; redirect = options.redirect ?? false
    },
    async close() { const closed = new Promise<void>(resolve => server.close(() => resolve())); for (const socket of sockets) socket.destroy(); await closed } }
}
it('真实只读scene summary→Job→下载固定bytes，不外发任何POST；独立成本85分及CDN无key', async () => {
  await using(async h => {
    expect(await h.scene.status('scene /id', identity)).toEqual({ state: 'completed', output, costCents: 85 })
    expect(await h.scene.downloadSceneBytes(output, identity)).toEqual({ bytes: new Uint8Array(bytes), mediaType: 'image/png' })
    expect(h.calls).toEqual([{ method: 'GET', path: '/v1/jobs/scene%20%2Fid/status?wait=0', auth: 'Bearer synthetic-scene' },
      { method: 'GET', path: '/v1/jobs/scene%20%2Fid', auth: 'Bearer synthetic-scene' }, { method: 'GET', path: '/result', auth: undefined }])
  })
})
it('pending仅summary；失败和取消不下载/不注册/不付费next；身份变化与空ID零HTTP', async () => {
  await using(async h => {
    await expect(h.scene.status('scene /id', 'rotated')).rejects.toThrow('credential identity changed')
    await expect(h.scene.status('', identity)).rejects.toThrow('Invalid Yir scene protocol'); expect(h.calls).toEqual([])
    h.state('running'); expect(await h.scene.status('scene /id', identity)).toEqual({ state: 'pending' })
    h.state('failed'); expect(await h.scene.status('scene /id', identity)).toEqual({ state: 'failed', code: 'scene_failed', message: 'yir scene job failed', retryable: false })
    h.state('cancelled'); expect(await h.scene.status('scene /id', identity)).toMatchObject({ state: 'failed', code: 'yir_cancelled' })
    expect(h.calls).toHaveLength(3); expect(h.calls.every(call => call.method === 'GET' && call.path.endsWith('/status?wait=0'))).toBe(true)
  })
})
it('真实HTTP失败/JSON协议失败不变pending；socket原Error及观测stack保持', async () => {
  await using(async h => { h.status(503); await expect(h.scene.status('scene /id', identity)).rejects.toMatchObject({ code: 'yir_scene_503', retryable: true }) })
  await using(async h => { h.malformed(); await expect(h.scene.status('scene /id', identity)).rejects.toBeInstanceOf(SyntaxError) })
  await using(async h => {
    h.drop(); const error: unknown = await h.scene.status('scene /id', identity).catch(failure => failure)
    expect(error).toBe(h.error()); expect(h.stack()).toBeTruthy(); expect(error instanceof Error ? error.stack : undefined).toBe(h.stack())
    expect(h.calls).toHaveLength(1)
  })
})
it('下载严格type/声明长度/HTTP，沿原CDN默认重定向策略且无gateway授权', async () => {
  for (const options of [{ type: 'image/jpeg' }, { declared: String(MAX_SCENE_BYTES + 1) }, { status: 503 }]) await using(async h => {
    h.download(options); await expect(h.scene.downloadSceneBytes(output, identity)).rejects.toBeInstanceOf(Error)
    expect(h.calls.every(call => call.auth === undefined)).toBe(true)
  })
  await using(async h => { h.download({ chunked: true, redirect: true }); expect((await h.scene.downloadSceneBytes(output, identity)).bytes).toEqual(new Uint8Array(bytes)); expect(h.calls.map(call => call.path)).toEqual(['/result', '/redirected']) })
})
it('实际无长流超过64MiB即取消并拒绝，不按声明长度免计数', async () => {
  await using(async h => {
    h.download({ chunked: true, oversized: true }); await expect(h.scene.downloadSceneBytes(output, identity)).rejects.toThrow('Invalid Yir scene protocol')
    await expect.poll(h.downloadClosed, { timeout: 2000 }).toBe(true)
  })
})

it('真实settled金额明确区分实际0/未知和有效边界，非法金额不伪造零费用', async () => {
  const cases: Array<[unknown, number | undefined]> = [[0, 0], ['0', 0], [0.845, 85], ['0.845', 85],
    ['21474836.47', 2147483647], [null, undefined], [undefined, undefined], ['', undefined], ['   ', undefined]]
  for (const [amount, cents] of cases) await using(async h => {
    h.billing(amount); expect(await h.scene.status('scene /id', identity)).toEqual({ state: 'completed', output, costCents: cents })
  })
  for (const amount of [true, false, -1, '-0.001', 'Infinity', '1e999', 'bad', '21474836.48']) await using(async h => {
    h.billing(amount); await expect(h.scene.status('scene /id', identity)).rejects.toThrow('Invalid Yir scene protocol')
  })
  await using(async h => { h.billing('not-numeric-yet', 'pending'); expect(await h.scene.status('scene /id', identity)).toEqual({ state: 'completed', output, costCents: undefined }) })
})
it('官方三个pending状态仅summary，未知拼写明确拒绝而非假处理中', async () => {
  for (const state of ['queued', 'running', 'delivering']) await using(async h => {
    h.state(state); expect(await h.scene.status('scene /id', identity)).toEqual({ state: 'pending' }); expect(h.calls).toHaveLength(1)
  })
  for (const state of ['', 'pending', 'processing', 'runing']) await using(async h => {
    h.state(state); await expect(h.scene.status('scene /id', identity)).rejects.toThrow('Invalid Yir scene protocol'); expect(h.calls).toHaveLength(1)
  })
})
