import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { defaultStyle, site } from '../../src/config/site'
import { createYirProvider } from '../../src/server/video/yir'

/** 原生HTTP只发送到本例端口，供应商地址仍在执行器严格校验。 */
it.each(['single', 'scene'] as const)('%s首提按冻结字节和键发送，配置变化不改身份或旧scene元数据', async stage => {
  const captured: { body: string; key: string | undefined; auth: string | undefined }[] = []
  let reply = '{"id":"accepted"}', status = 200
  const sockets = new Set<import('node:net').Socket>()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    captured.push({ body: Buffer.concat(chunks).toString(), key: request.headers['idempotency-key'] as string | undefined, auth: request.headers.authorization })
    response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' }); response.end(reply)
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing HTTP test port')
  const seen: string[] = []
  const transport: typeof fetch = async (url, init) => { seen.push(String(url)); return fetch(`http://127.0.0.1:${address.port}/capture`, init) }
  const provider = createYirProvider({ SITE_URL: 'https://site.example', YIR_API_KEY: 'synthetic-yir' }, transport)
  const style = { ...defaultStyle, scene: stage === 'scene' ? { frame: 'frame.png', prompt: 'scene prompt' } : null, prompt: 'video prompt' }
  const input = { generationId: 'gen', style, durationSeconds: 12, imageUrl: 'https://input.example/a',
    sourceVideoUrl: 'https://source.example/a', sourceVideoKey: 'templates/a', webhookUrl: 'https://callback.example/a', meta: {} }
  const mutable = site.video.yir as { model: string; resolution: string; prompt: string; routingOnly: readonly string[] | null; costCentsPerSecond: number; sceneImage: { costCents: number } }
  const old = { model: mutable.model, resolution: mutable.resolution, prompt: mutable.prompt, routingOnly: mutable.routingOnly }
  const oldCosts = { sceneCents: mutable.sceneImage.costCents, videoCents: Math.round(input.durationSeconds * mutable.costCentsPerSecond) }
  const oldRate = mutable.costCentsPerSecond, oldSceneCost = mutable.sceneImage.costCents
  try {
    const plan = await provider.prepareInitial(input)
    const frozenBody = ' { "model":"frozen", "input":{}, "parameters":{} }\n'
    plan.rawBody = frozenBody
    const endpoint = `https://gateway.yir.ai/v1/${stage === 'scene' ? 'images' : 'videos'}/generations`
    const key = stage === 'scene' ? 'gen:scene' : 'gen'
    const continuation = plan.continuationBody
    if (stage === 'scene') expect(JSON.parse(continuation!).costs).toEqual(oldCosts)
    expect(plan).toMatchObject({ provider: 'yir', stage, schemaVersion: 1, endpoint, idempotencyKey: key })
    expect(plan.authIdentity).toMatch(/^YIR_API_KEY:sha256:[a-f0-9]{64}$/)
    mutable.costCentsPerSecond = 999; mutable.sceneImage.costCents = 777
    input.imageUrl = 'changed'; mutable.model = 'changed'; mutable.resolution = 'changed'; mutable.prompt = 'changed'; mutable.routingOnly = ['changed']
    const meta = stage === 'single' ? {} : { stage: 'scene', generationId: 'gen', durationSeconds: 12,
      sourceVideoUrl: 'https://source.example/a', webhookUrl: 'https://callback.example/a', prompt: 'video prompt' }
    expect(await provider.executeInitial(plan)).toEqual({ requestId: 'accepted', meta })
    expect(plan.rawBody).toBe(frozenBody); expect(plan.continuationBody).toBe(continuation)
    expect(seen).toEqual([endpoint]); expect(captured).toEqual([{ body: frozenBody, key, auth: 'Bearer synthetic-yir' }])
    if (stage === 'scene') {
      const valid = JSON.parse(continuation!) as Record<string, unknown>
      const broken: unknown[] = [null, [], {}, { ...valid, generationId: '' }, { ...valid, durationSeconds: 0 },
        { ...valid, sourceVideoUrl: null }, { ...valid, webhookUrl: null }, { ...valid, prompt: undefined },
        { ...valid, video: null }, { ...valid, video: { model: 'm', resolution: 'r', prompt: 'p' } },
        { ...valid, video: { model: '', resolution: 'r', prompt: 'p', routingOnly: null } },
        { ...valid, video: { model: 'm', resolution: '', prompt: 'p', routingOnly: null } },
        { ...valid, video: { model: 'm', resolution: 'r', prompt: null, routingOnly: null } },
        { ...valid, video: { model: 'm', resolution: 'r', prompt: 'p', routingOnly: [3] } }]
      for (const costs of [null, [], {}, { sceneCents: 0, videoCents: 1 }, { sceneCents: -1, videoCents: 1 },
        { sceneCents: 1.5, videoCents: 1 }, { sceneCents: '4', videoCents: 1 }, { sceneCents: 1, videoCents: 0 },
        { sceneCents: 1, videoCents: -1 }, { sceneCents: 1, videoCents: 1.5 }, { sceneCents: 1, videoCents: Number.MAX_SAFE_INTEGER },
        { sceneCents: Number.MAX_SAFE_INTEGER + 1, videoCents: 1 }, { sceneCents: 1, videoCents: null }, { sceneCents: 1, videoCents: 2, extra: 1 }]) broken.push({ ...valid, costs })
      const before = captured.length
      for (const value of broken) await expect(provider.executeInitial({ ...plan, continuationBody: JSON.stringify(value) }))
        .rejects.toThrow('Invalid Yir scene continuation')
      await expect(provider.executeInitial({ ...plan, continuationBody: '{broken' })).rejects.toBeInstanceOf(SyntaxError)
      expect(captured).toHaveLength(before)
      const legacy = { ...valid }; delete legacy.costs
      const legacyBody = JSON.stringify(legacy)
      expect(await provider.executeInitial({ ...plan, continuationBody: legacyBody })).toEqual({ requestId: 'accepted', meta })
      expect(captured.at(-1)).toEqual({ body: frozenBody, key, auth: 'Bearer synthetic-yir' })
      expect(legacyBody).not.toContain('costs')
    }
    reply = '{broken'; await expect(provider.executeInitial(plan)).rejects.toBeInstanceOf(SyntaxError)
    reply = '{}'; await expect(provider.executeInitial(plan)).rejects.toMatchObject({ code: 'yir_submit_no_id' })
    status = 409; reply = '{"error":{"code":"conflict","retryable":false}}'
    await expect(provider.executeInitial(plan)).rejects.toMatchObject({ code: 'conflict', retryable: false })
    const before = captured.length
    await expect(provider.executeInitial({ ...plan, endpoint: 'https://evil.example/' })).rejects.toThrow('Invalid Yir')
    await expect(createYirProvider({ SITE_URL: 'https://site.example', YIR_API_KEY: 'rotated' }, transport).executeInitial(plan)).rejects.toThrow('identity changed')
    expect(captured).toHaveLength(before)
  } finally {
    Object.assign(mutable, old); mutable.costCentsPerSecond = oldRate; mutable.sceneImage.costCents = oldSceneCost
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    for (const socket of sockets) socket.destroy()
    await closed
  }
})

it('execute网络原Error与stack不改变；prepare不发HTTP，缺密钥在网络前拒绝', async () => {
  const failure = new Error('Actual transport failure'), stack = failure.stack
  let count = 0
  const transport: typeof fetch = async () => { count++; throw failure }
  const provider = createYirProvider({ SITE_URL: 'https://site.example', YIR_API_KEY: 'synthetic' }, transport)
  const input = { generationId: 'gen', style: { ...defaultStyle, scene: null }, durationSeconds: 12, imageUrl: 'image',
    sourceVideoUrl: 'video', sourceVideoKey: 'templates/a', webhookUrl: 'http://callback.example/', meta: {} }
  const plan = await provider.prepareInitial(input)
  expect(count).toBe(0)
  await expect(provider.executeInitial(plan)).rejects.toBe(failure); expect(failure.stack).toBe(stack); expect(count).toBe(1)
  await expect(createYirProvider({ SITE_URL: 'https://site.example' }, transport).prepareInitial(input)).rejects.toMatchObject({ code: 'provider_not_configured' })
  expect(count).toBe(1)
})
