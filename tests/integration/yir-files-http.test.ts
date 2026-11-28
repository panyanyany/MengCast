import { createServer, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { createYirProvider } from '../../src/server/video/yir'
import { createYirFilesProvider } from '../../src/server/video/yir-files'

const metadata = { name: 'scene.png', mediaType: 'image/png', byteLength: 7 }
const rawBody = ' { "files": [{"name":"scene.png", "media_type":"image/png", "size":7}] }\n'
const fileId = 'file id/encoded'
const rootExpiry = 2064269400, uploadExpiry = 2064269100
const pending = { id: fileId, object: 'file', status: 'pending_upload', name: 'scene.png', media_type: 'image/png', size: 7,
  expires_at: rootExpiry, upload: { type: 'multipart', expires_at: uploadExpiry,
    parts: [{ part_number: 1, size: 7, url: 'https://upload.synthetic/part?signature=synthetic' }] } }
/** 仅自有随机端口真实HTTP；transport拒绝非固定gateway目标，绝不访问其它本地或外部服务。 */
async function using(run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const h = await harness()
  try { await run(h) } finally { await h.close() }
}
async function harness() {
  const captured: { path: string; method: string; body: string; headers: IncomingMessage['headers'] }[] = []
  const seen: string[] = [], sockets = new Set<Socket>()
  let reply = JSON.stringify({ files: [{ id: fileId }] }), status = 201, disconnect = false
  let transportError: unknown, transportStack: string | undefined
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      captured.push({ path: request.url ?? '', method: request.method ?? '', body: Buffer.concat(chunks).toString(), headers: request.headers })
      if (disconnect) { request.socket.destroy(); return }
      response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' }); response.end(reply)
    })().catch(() => response.destroy())
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  async function close() {
    const closed = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    for (const socket of sockets) socket.destroy()
    await closed
  }
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing own HTTP port')
    const origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.origin !== 'https://gateway.yir.ai' || !/^\/v1\/files(?:\/[^/]+)?$/.test(url.pathname) || url.search || url.hash) throw new Error('Blocked non-harness request')
      const target = new URL(url.pathname, origin)
      if (target.origin !== origin) throw new Error('Blocked non-harness origin')
      seen.push(url.href)
      try { return await fetch(target, init) } catch (error) { transportError = error; transportStack = error instanceof Error ? error.stack : undefined; throw error }
    }
    const provider = createYirProvider({ SITE_URL: 'https://site.example', YIR_API_KEY: 'synthetic-yir' }, transport)
    const identity = await provider.files.credentialIdentity()
    expect(identity).toBe(`YIR_API_KEY:sha256:${createHash('sha256').update('synthetic-yir').digest('hex')}`)
    const plan = { authIdentity: identity, idempotencyKey: 'generation:scene-file', rawBody }
    return { captured, seen, transport, files: provider.files, identity, plan, close,
      reply(value: unknown, code = 200) { reply = JSON.stringify(value); status = code },
      malformed() { reply = '{broken'; status = 200 }, breakSocket() { disconnect = true },
      error() { return transportError }, errorStack() { return transportStack } }
  } catch (error) { await close(); throw error }
}

it('实际Yir同配置Files能力原字节/固定键注册，合法ID先返回保receipt；GET再单独核metadata/parts', async () => {
  await using(async h => {
    h.reply({ files: [{ id: fileId, name: 'broken metadata', upload: null }] }, 201)
    expect(await h.files.register(h.plan)).toEqual({ fileId })
    expect(h.captured).toHaveLength(1)
    expect(h.captured[0]).toMatchObject({ path: '/v1/files', method: 'POST', body: rawBody,
      headers: { authorization: 'Bearer synthetic-yir', 'idempotency-key': 'generation:scene-file', 'content-type': 'application/json' } })
    h.reply(pending)
    expect(await h.files.get(fileId, h.identity, metadata)).toEqual({ id: fileId, status: 'pending_upload', ...metadata,
      expiresAt: rootExpiry, upload: { expiresAt: uploadExpiry, part: { number: 1, size: 7, url: pending.upload.parts[0]!.url } } })
    expect(h.captured[1]).toMatchObject({ path: '/v1/files/file%20id%2Fencoded', method: 'GET', body: '' })
    expect(h.captured[1]!.headers['idempotency-key']).toBeUndefined()
    expect(h.seen).toEqual(['https://gateway.yir.ai/v1/files', 'https://gateway.yir.ai/v1/files/file%20id%2Fencoded'])
  })
})
it('known ID恢复只GET；空ID/换凭据/非法metadata与冻结原文均在HTTP前拒绝', async () => {
  await using(async h => {
    h.reply({ ...pending, status: 'processing', upload: undefined })
    expect(await h.files.get(fileId, h.identity, metadata)).toMatchObject({ status: 'processing', upload: null })
    const before = h.captured.length
    await expect(h.files.get('', h.identity, metadata)).rejects.toThrow('Invalid Yir Files protocol')
    await expect(h.files.get(fileId, 'changed', metadata)).rejects.toThrow('identity changed')
    await expect(createYirFilesProvider({ YIR_API_KEY: 'rotated' }, h.transport).register(h.plan)).rejects.toThrow('identity changed')
    await expect(createYirFilesProvider({}, h.transport).credentialIdentity()).rejects.toMatchObject({ code: 'provider_not_configured' })
    for (const patch of [{ byteLength: 0 }, { byteLength: 67108865 }, { byteLength: 1.5 }, { name: '' }, { mediaType: 'video/mp4' }]) {
      await expect(h.files.get(fileId, h.identity, { ...metadata, ...patch })).rejects.toThrow('Invalid Yir Files protocol')
    }
    for (const value of [{ files: [] }, { files: [{ name: 'scene.png', media_type: 'image/png', size: 0 }] },
      { files: [{ name: 'scene.png', media_type: 'image/png', size: 7, extra: true }] }]) {
      await expect(h.files.register({ ...h.plan, rawBody: JSON.stringify(value) })).rejects.toThrow('Invalid Yir Files protocol')
    }
    for (const key of ['', 'x'.repeat(201)]) await expect(h.files.register({ ...h.plan, idempotencyKey: key })).rejects.toThrow('Invalid Yir Files protocol')
    expect(h.captured).toHaveLength(before); expect(h.captured.every(call => call.method === 'GET')).toBe(true)
  })
})
it('GET严格拒绝错ID/metadata/未知status/旧single及损坏multipart，响应不能兜底pending', async () => {
  await using(async h => {
    const broken = [{ ...pending, id: 'other' }, { ...pending, name: 'other' }, { ...pending, media_type: 'image/jpeg' },
      { ...pending, size: 8 }, { ...pending, object: 'other' }, { ...pending, status: 'unknown' },
      { ...pending, upload: { type: 'single', url: pending.upload.parts[0]!.url } }, { ...pending, upload: null },
      { ...pending, upload: { ...pending.upload, parts: [] } },
      { ...pending, upload: { ...pending.upload, parts: [...pending.upload.parts, ...pending.upload.parts] } },
      { ...pending, upload: { ...pending.upload, parts: [{ ...pending.upload.parts[0], part_number: 2 }] } },
      { ...pending, upload: { ...pending.upload, parts: [{ ...pending.upload.parts[0], size: 8 }] } },
      { ...pending, upload: { ...pending.upload, expires_at: '2064269100' } },
      { ...pending, status: 'ready', expires_at: undefined }, { ...pending, expires_at: null },
      { ...pending, upload: { ...pending.upload, parts: [{ ...pending.upload.parts[0], url: 'http://upload.synthetic/part' }] } },
      { ...pending, upload: { ...pending.upload, parts: [{ ...pending.upload.parts[0], url: 'https://user:pass@upload.synthetic/part' }] } },
      { ...pending, upload: { ...pending.upload, parts: [{ ...pending.upload.parts[0], url: 'https://upload.synthetic/part#fragment' }] } },
      { ...pending, upload: { ...pending.upload, parts: [{ ...pending.upload.parts[0], url: 'invalid signed input' }] } },
      { ...pending, expires_at: 0 }, { ...pending, expires_at: Infinity }, { ...pending, expires_at: 1.5 }, { ...pending, expires_at: Number.MAX_SAFE_INTEGER }]
    for (const value of broken) {
      h.reply(value); await expect(h.files.get(fileId, h.identity, metadata)).rejects.toThrow('Invalid Yir Files protocol')
    }
    expect(h.captured.every(call => call.method === 'GET')).toBe(true)
    for (const state of ['ready', 'failed', 'expired']) {
      h.reply({ ...pending, status: state, upload: undefined })
      expect(await h.files.get(fileId, h.identity, metadata)).toMatchObject({ status: state, expiresAt: rootExpiry, upload: null })
    }
  })
})
it('HTTP冲突/限流/故障与坏JSON不吞；注册无ID明确诊断，不内部重新POST', async () => {
  await using(async h => {
    for (const code of [409, 429, 503]) {
      h.reply({ error: { message: 'untrusted signed URL', retryable: true } }, code)
      await expect(h.files.register(h.plan)).rejects.toMatchObject({ code: `yir_files_${code}`,
        message: `Yir Files HTTP ${code}`, retryable: code !== 409 })
    }
    h.malformed(); await expect(h.files.register(h.plan)).rejects.toBeInstanceOf(SyntaxError)
    for (const value of [{}, { files: [] }, { files: [{}] }, { files: [{ id: '' }] }]) {
      h.reply(value); await expect(h.files.register(h.plan)).rejects.toThrow('Invalid Yir Files protocol')
    }
    h.reply({}, 503); await expect(h.files.get(fileId, h.identity, metadata)).rejects.toMatchObject({ code: 'yir_files_503' })
    h.malformed(); await expect(h.files.get(fileId, h.identity, metadata)).rejects.toBeInstanceOf(SyntaxError)
    expect(h.captured).toHaveLength(10)
  })
})
it('真实socket断开时原fetch错误身份/stack直接保留，只执行本次一次POST', async () => {
  await using(async h => {
    h.breakSocket()
    const error: unknown = await h.files.register(h.plan).catch(failure => failure)
    expect(error).toBe(h.error()); expect(error).toBeInstanceOf(TypeError)
    const stack = error instanceof Error ? error.stack : undefined
    expect(stack).toBeTruthy(); expect(error instanceof Error ? error.stack : undefined).toBe(h.errorStack())
    expect(h.captured).toHaveLength(1)
  })
})
