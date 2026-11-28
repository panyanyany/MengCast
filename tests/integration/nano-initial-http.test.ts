import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { defaultStyle, site } from '../../src/config/site'
import { createNanoapiProvider } from '../../src/server/video/nanoapi'

/** 精确本机HTTP验证新首提只POST，不把列表查询模拟为强幂等。 */
it('唯一启动路径原字节POST，无GET查重；配置变化与响应失败不自动重发', async () => {
  const captures: { body: string; method: string | undefined; auth: string | undefined }[] = []
  let reply = '{"data":{"id":"accepted"}}', status = 200
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    captures.push({ body: Buffer.concat(chunks).toString(), method: request.method, auth: request.headers.authorization })
    response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' }); response.end(reply)
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  const seen: string[] = []
  const transport: typeof fetch = async (url, init) => { seen.push(String(url)); return fetch(`http://127.0.0.1:${address.port}/capture`, init) }
  const provider = createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic-nano' }, transport)
  const input = { generationId: 'gen', style: { ...defaultStyle, scene: null, prompt: 'old' }, durationSeconds: 12,
    imageUrl: 'https://image.example/', sourceVideoUrl: 'https://video.example/', sourceVideoKey: 'templates/a', webhookUrl: 'https://callback.example/', meta: {} }
  const mutable = site.video.nanoapi as { model: string; mode: string; resolution: string; prompt: string }
  const before = { model: mutable.model, mode: mutable.mode, resolution: mutable.resolution, prompt: mutable.prompt }
  try {
    const plan = await provider.prepareInitial(input)
    expect(captures).toEqual([])
    const frozenBody = ' { "model":"frozen", "mode":"motion_control", "resolution":"480p", "image_urls":["i"], "video_url":"v" }\n'
    plan.rawBody = frozenBody
    input.imageUrl = 'changed'; mutable.model = 'changed'; mutable.mode = 'changed'; mutable.resolution = 'changed'; mutable.prompt = 'changed'
    expect(await provider.executeInitial(plan)).toEqual({ requestId: 'accepted', meta: {} })
    expect(plan.rawBody).toBe(frozenBody)
    expect(seen).toEqual(['https://api.nanoapi.ai/v1/tasks'])
    expect(captures).toEqual([{ body: frozenBody, method: 'POST', auth: 'Bearer synthetic-nano' }])
    const malformed = [
      { ...plan, endpoint: 'https://evil.example/' }, { ...plan, stage: 'scene' as const },
      { ...plan, idempotencyKey: 'invented' }, { ...plan, continuationBody: '{}' },
      { ...plan, rawBody: 'null' }, { ...plan, rawBody: '[]' }, { ...plan, rawBody: '{}' },
      { ...plan, rawBody: '{"model":"m","mode":"x","resolution":"r","video_url":"v","image_urls":["i"],"client_id":"unsupported"}' },
    ]
    for (const bad of malformed) await expect(provider.executeInitial(bad)).rejects.toThrow('Invalid NanoAPI')
    await expect(createNanoapiProvider({ NANOAPI_API_KEY: 'rotated' }, transport).executeInitial(plan)).rejects.toThrow('identity changed')
    expect(captures).toHaveLength(1)
    // 每次显式调用恰一请求，执行器本身不循环查询/重试；宿主unknown不得再次调用。
    reply = '{broken'; await expect(provider.executeInitial(plan)).rejects.toBeInstanceOf(SyntaxError); expect(captures).toHaveLength(2)
    reply = '{"data":{}}'; await expect(provider.executeInitial(plan)).rejects.toMatchObject({ code: 'nanoapi_submit_no_id' }); expect(captures).toHaveLength(3)
    status = 503; reply = '{"message":"unavailable"}'
    await expect(provider.executeInitial(plan)).rejects.toMatchObject({ code: 'nanoapi_submit_503', retryable: true }); expect(captures).toHaveLength(4)
  } finally {
    Object.assign(mutable, before)
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const socket of sockets) socket.destroy()
    await closed
  }
})

it('未知transport Error/stack原样抛出，缺密钥和坏JSON零发送', async () => {
  const failure = new Error('Actual transport failure'), stack = failure.stack
  let count = 0
  const transport: typeof fetch = async () => { count++; throw failure }
  const provider = createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, transport)
  const plan = await provider.prepareInitial({ generationId: 'gen', style: { ...defaultStyle, scene: null }, durationSeconds: 12,
    imageUrl: 'image', sourceVideoUrl: 'video', sourceVideoKey: 'templates/a', webhookUrl: 'https://callback.example/', meta: {} })
  await expect(provider.executeInitial({ ...plan, rawBody: '{broken' })).rejects.toBeInstanceOf(SyntaxError)
  await expect(createNanoapiProvider({}, transport).executeInitial(plan)).rejects.toMatchObject({ code: 'provider_not_configured' })
  expect(count).toBe(0)
  await expect(provider.executeInitial(plan)).rejects.toBe(failure)
  expect(failure.stack).toBe(stack); expect(count).toBe(1)
})
