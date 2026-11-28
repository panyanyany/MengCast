import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { createYirFilesProvider, type YirFilePartUpload } from '../../src/server/video/yir-files'
import { VideoProviderError } from '../../src/server/video/types'

const bytes = new Uint8Array([0, 1, 255, 3, 4, 5, 6])
const metadata = { name: 'scene.png', mediaType: 'image/png', byteLength: 7 }
/** 固定bytes哈希由Node独立计算，不拿待测实现的返回值做期望。 */
const sha256 = createHash('sha256').update(bytes).digest('hex')
async function using(run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const h = await harness()
  try { await run(h) } finally { await h.close() }
}
/** 两个虚拟协议origin都只映射本harness随机监听；未知URL绝不访问外部或其它本地服务。 */
async function harness() {
  const captured: { path: string; method: string; body: Buffer; auth: string | undefined;
    key: string | string[] | undefined; type: string | undefined; length: string | undefined }[] = []
  const sockets = new Set<Socket>()
  const expiry = Math.floor(Date.now() / 1000) + 900, lease = expiry - 300
  let redirectPut = false
  let state = 'pending_upload', partPath = '/part-old', failOn = '', breakOn = '', afterComplete = 'ready'
  let transportError: unknown, transportStack: string | undefined
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const path = request.url ?? '', method = request.method ?? ''
      captured.push({ path, method, body: Buffer.concat(chunks), auth: request.headers.authorization,
        key: request.headers['idempotency-key'], type: request.headers['content-type'], length: request.headers['content-length'] })
      const action = method === 'PUT' ? 'PUT' : path.endsWith('/complete') ? 'COMPLETE' : 'GET'
      if (action === 'PUT' && redirectPut) {
        response.writeHead(302, { Location: `http://${request.headers.host}/forbidden-redirect`, Connection: 'close' }); response.end(); return
      }
      if (action === breakOn) { request.socket.destroy(); return }
      response.writeHead(action === failOn ? 503 : 200, { 'Content-Type': 'application/json', Connection: 'close' })
      if (action === failOn) { response.end('{"error":{"message":"synthetic failure"}}'); return }
      if (action === 'COMPLETE') { state = afterComplete; response.end('{}'); return }
      if (action === 'PUT') { response.end(); return }
      response.end(JSON.stringify({ id: 'file', object: 'file', status: state, name: metadata.name,
        media_type: metadata.mediaType, size: metadata.byteLength, expires_at: expiry,
        upload: state === 'pending_upload' ? { type: 'multipart', expires_at: lease,
          parts: [{ part_number: 1, size: 7, url: `https://upload.synthetic${partPath}?signature=synthetic` }] } : undefined }))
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
      const gateway = url.origin === 'https://gateway.yir.ai' && /^\/v1\/files\/file(?:\/complete)?$/.test(url.pathname) && !url.search
      const signed = url.origin === 'https://upload.synthetic' && /^\/part-(?:old|new)$/.test(url.pathname) && url.search === '?signature=synthetic'
      if ((!gateway && !signed) || url.hash) throw new Error('Blocked non-harness request')
      const target = new URL(url.pathname + url.search, origin)
      if (target.origin !== origin) throw new Error('Blocked non-harness origin')
      try { return await fetch(target, init) } catch (error) {
        transportError = error; transportStack = error instanceof Error ? error.stack : undefined; throw error
      }
    }
    const files = createYirFilesProvider({ YIR_API_KEY: 'synthetic-yir' }, transport), identity = await files.credentialIdentity()
    const get = () => files.get('file', identity, metadata)
    const command = async (): Promise<YirFilePartUpload> => ({ fileId: 'file', authIdentity: identity, metadata,
      sha256, bytes: bytes.slice(), current: await get() })
    return { files, identity, get, command, captured, expiry, lease, close,
      state(value: string) { state = value }, newPart() { partPath = '/part-new' }, processing() { afterComplete = 'processing' },
      redirect() { redirectPut = true },
      fail(value: string) { failOn = value }, breakSocket(value: string) { breakOn = value },
      error() { return transportError }, stack() { return transportStack } }
  } catch (error) { await close(); throw error }
}
it('真实GET→固定全bytes PUT无APIkey→complete{}→GET ready，root expiry不同于上传lease', async () => {
  await using(async h => {
    const c = await h.command()
    const uploading = h.files.putPart(c); c.bytes.fill(9)
    await uploading
    await h.files.complete('file', h.identity)
    expect(await h.get()).toEqual({ id: 'file', status: 'ready', ...metadata, expiresAt: h.expiry, upload: null })
    expect(h.captured.map(call => [call.method, call.path])).toEqual([['GET', '/v1/files/file'],
      ['PUT', '/part-old?signature=synthetic'], ['POST', '/v1/files/file/complete'], ['GET', '/v1/files/file']])
    const put = h.captured[1]!, complete = h.captured[2]!
    expect(put.body).toEqual(Buffer.from(bytes)); expect(createHash('sha256').update(put.body).digest('hex')).toBe(sha256)
    expect(put).toMatchObject({ type: 'image/png', length: '7', auth: undefined, key: undefined })
    expect(complete.body.toString()).toBe('{}'); expect(complete).toMatchObject({ auth: 'Bearer synthetic-yir', type: 'application/json', key: undefined })
    expect(c.current.upload?.expiresAt).toBe(h.lease); expect(h.expiry).not.toBe(h.lease)
  })
})
it('原固定length/hash/type/身份及单part资格必须匹配，错值和过期lease全部零PUT', async () => {
  await using(async h => {
    const c = await h.command(), upload = c.current.upload
    if (!upload) throw new Error('Missing actual multipart fixture')
    const invalid: Array<Partial<YirFilePartUpload>> = [{ fileId: 'other' }, { authIdentity: 'rotated' },
      { bytes: new Uint8Array([0]) }, { bytes: new Uint8Array([6, 5, 4, 3, 255, 1, 0]) }, { sha256: 'a'.repeat(64) },
      { metadata: { ...metadata, mediaType: 'image/jpeg' } }, { metadata: { ...metadata, byteLength: 67108865 } },
      { current: { ...c.current, status: 'processing' } }, { current: { ...c.current, upload: null } },
      { current: { ...c.current, upload: { ...upload, expiresAt: Math.floor(Date.now() / 1000) - 1 } } },
      { current: { ...c.current, expiresAt: Math.floor(Date.now() / 1000) - 1 } },
      { current: { ...c.current, upload: { ...upload, part: { ...upload.part, size: 8 } } } },
      { current: { ...c.current, upload: { ...upload, part: { ...upload.part, url: 'https://user:pass@upload.synthetic/part-old' } } } }]
    for (const patch of invalid) await expect(h.files.putPart({ ...c, ...patch })).rejects.toBeInstanceOf(Error)
    await expect(Reflect.apply(h.files.putPart, h.files, [{ ...c, current: { ...c.current, upload: { ...upload, part: { ...upload.part, number: 2 } } } }]))
      .rejects.toThrow('Invalid Yir Files protocol')
    await expect(h.files.complete('', h.identity)).rejects.toThrow('Invalid Yir Files protocol')
    await expect(h.files.complete('file', 'rotated')).rejects.toThrow('identity changed')
    expect(h.captured.map(call => call.method)).toEqual(['GET'])
  })
})
it('已知ID重新GET只用当前part；processing不假ready，不循环也不隐式register', async () => {
  await using(async h => {
    await h.get(); h.newPart()
    const current = await h.command()
    await h.files.putPart(current); h.processing(); await h.files.complete('file', h.identity)
    expect(await h.get()).toMatchObject({ status: 'processing', expiresAt: h.expiry, upload: null })
    expect(h.captured.filter(call => call.method === 'PUT').map(call => call.path)).toEqual(['/part-new?signature=synthetic'])
    expect(h.captured.filter(call => call.method === 'POST').map(call => call.path)).toEqual(['/v1/files/file/complete'])
    for (const state of ['failed', 'expired']) {
      h.state(state); const observed = await h.command()
      expect(observed.current.status).toBe(state); await expect(h.files.putPart(observed)).rejects.toThrow('Invalid Yir Files protocol')
    }
    expect(h.captured.filter(call => call.method === 'PUT')).toHaveLength(1)
  })
})
it('实际PUT或complete HTTP失败不继续下一请求，GET故障不创建Files', async () => {
  await using(async h => {
    const c = await h.command(); h.fail('PUT')
    await expect(h.files.putPart(c)).rejects.toMatchObject({ code: 'yir_files_put_503', retryable: true })
    expect(h.captured.map(call => call.method)).toEqual(['GET', 'PUT'])
    h.fail('COMPLETE'); await expect(h.files.complete('file', h.identity)).rejects.toMatchObject({ code: 'yir_files_503' })
    expect(h.captured.map(call => call.method)).toEqual(['GET', 'PUT', 'POST'])
    h.fail('GET'); await expect(h.get()).rejects.toMatchObject({ code: 'yir_files_503' })
    expect(h.captured.map(call => call.method)).toEqual(['GET', 'PUT', 'POST', 'GET'])
  })
})
it.each(['PUT', 'COMPLETE'])('实际%s socket断连原错误身份/观测stack不改变，无内部重试', async action => {
  await using(async h => {
    const c = await h.command(); h.breakSocket(action)
    const pending = action === 'PUT' ? h.files.putPart(c) : h.files.complete('file', h.identity)
    const error: unknown = await pending.catch(failure => failure)
    expect(error).toBe(h.error()); expect(error).toBeInstanceOf(TypeError)
    expect(h.stack()).toBeTruthy(); expect(error instanceof Error ? error.stack : undefined).toBe(h.stack())
    expect(h.captured).toHaveLength(2)
  })
})

it('签名PUT实际302不跟随，即使Location仍为自有监听也明确拒绝', async () => {
  await using(async h => {
    const c = await h.command(); h.redirect()
    // manual在Workers与Node都拒绝跳转；302必须是明确且不可重试的服务商错误。
    const error: unknown = await h.files.putPart(c).catch(error => error)
    expect(error).toBeInstanceOf(VideoProviderError)
    expect(error).toMatchObject({ code: 'yir_files_put_302', retryable: false, message: 'Yir Files PUT HTTP 302' })
    expect(h.captured.map(call => call.path)).toEqual(['/v1/files/file', '/part-old?signature=synthetic'])
  })
})
