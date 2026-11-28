import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { defaultStyle, site } from '../../src/config/site'
import { createFalProvider } from '../../src/server/video/fal'

it('真实HTTP按冻结原字节发送，输入及当前配置变化不重建请求', async () => {
  const captures: { body: string; authorization: string | undefined; method: string | undefined }[] = []
  let responseBody = JSON.stringify({ request_id: 'accepted', status_url: 'https://status.example/id', response_url: 'https://result.example/id' })
  let status = 202
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    captures.push({ body: Buffer.concat(chunks).toString(), authorization: request.headers.authorization, method: request.method })
    response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' })
    response.end(responseBody)
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing HTTP test port')
  const seenEndpoints: string[] = []
  // 测试显式注入运输目的地；生产计划仍必须通过queue.fal.run准入。
  const transport: typeof fetch = async (endpoint, init) => {
    seenEndpoints.push(String(endpoint))
    return fetch(`http://127.0.0.1:${address.port}/capture`, init)
  }
  const provider = createFalProvider({ FAL_KEY: 'local-fixture' }, transport)
  const input = { generationId: 'gen', style: defaultStyle, durationSeconds: 12, meta: {},
    imageUrl: 'https://input.example/"中"', sourceVideoUrl: 'https://source.example/a', sourceVideoKey: 'templates/a', webhookUrl: 'https://callback.example/a' }
  const mutable = site.video as { falModel: string; resolution: string }
  const oldModel = mutable.falModel
  const oldResolution = mutable.resolution
  try {
    const plan = await provider.prepareInitial(input)
    // 非规范空白仍逐字发送，不能JSON.parse后重新stringify。
    const frozenBody = ' { "resolution" : "frozen", "image_url":"i", "video_url":"v" }\n'
    plan.rawBody = frozenBody
    const frozenEndpoint = plan.endpoint
    input.imageUrl = 'https://changed.example/'
    mutable.falModel = 'changed/model'
    mutable.resolution = 'changed'
    expect(await provider.executeInitial(plan)).toEqual({ requestId: 'accepted', meta: { statusUrl: 'https://status.example/id', responseUrl: 'https://result.example/id' } })
    expect(seenEndpoints).toEqual([frozenEndpoint])
    expect(plan.rawBody).toBe(frozenBody)
    expect(captures).toEqual([{ body: frozenBody, authorization: 'Key local-fixture', method: 'POST' }])
    // 旧生产submit也经过同一运输与返回映射。
    const expectedBody = (await provider.prepareInitial(input)).rawBody
    await provider.submit(input)
    expect(captures[1].body).toBe(expectedBody)
    status = 500
    await expect(provider.executeInitial(plan)).rejects.toMatchObject({ code: 'fal_submit_500', retryable: true })
    status = 202
    responseBody = '{}'
    await expect(provider.executeInitial(plan)).rejects.toThrow('no valid receipt')
    responseBody = '{bad'
    await expect(provider.executeInitial(plan)).rejects.toBeInstanceOf(SyntaxError)
  } finally {
    mutable.falModel = oldModel
    mutable.resolution = oldResolution
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const socket of sockets) socket.destroy()
    await closed
  }
})
