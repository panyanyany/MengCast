import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { S3Client, S3ServiceException } from '@aws-sdk/client-s3'
import { describe, expect, it, vi } from 'vitest'
import { createS3Storage } from '../../src/server/platform/s3-storage'
import { serveStoredObject } from '../../src/server/media'

/** 真实本机HTTP边界，绝不访问外部S3；生命周期只覆盖本探针。 */
async function probe(handle: (req: IncomingMessage, res: ServerResponse) => void,
  run: (storage: ReturnType<typeof createS3Storage>, client: S3Client) => Promise<void>, uploadTimeoutMs = 300_000, socketTimeoutMs = 3000) {
  const server = createServer(handle)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing address')
  const client = new S3Client({ endpoint: `http://127.0.0.1:${address.port}`, region: 'auto', forcePathStyle: true,
    maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
    requestHandler: { connectionTimeout: 1000, requestTimeout: 3000, socketTimeout: socketTimeoutMs, throwOnRequestTimeout: true } })
  try { await run(createS3Storage(client, 'bucket', uploadTimeoutMs), client) } finally {
    client.destroy(); const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections(); await closed
  }
}
const request = (headers?: HeadersInit, method = 'GET') => new Request('https://example.com', { headers, method })
const options = { cacheControl: 'private, no-store', downloadName: 'video.mp4' }

/** 最小协议端点只发明确响应，不复制产品适配器的状态映射。 */
function endpoint(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('etag', '"frozen"'); res.setHeader('content-type', 'video/mp4')
  if (req.url?.includes('missing')) { res.statusCode = 404; res.end(); return }
  if (req.headers['if-none-match'] === '"frozen"') { res.statusCode = 304; res.end(); return }
  if (req.headers['if-match'] === '"wrong"') { res.statusCode = 412; res.end(); return }
  if (req.headers.range) {
    res.statusCode = 206; res.setHeader('content-range', 'bytes 1-2/5'); res.setHeader('content-length', '2'); res.end('id'); return
  }
  res.setHeader('content-length', '5'); res.end(req.method === 'HEAD' ? undefined : 'video')
}

/** 明确的范围端点不实现被测If-Range，由适配器根据实际响应作决定。 */
function rangeEndpoint(req: IncomingMessage, res: ServerResponse, etag = '"current"', content = 'video') {
  res.setHeader('etag', etag)
  if (req.headers['if-match'] && req.headers['if-match'] !== '*' && req.headers['if-match'] !== etag) {
    res.statusCode = 412; res.end(); return
  }
  if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.end(); return }
  if (req.headers.range === 'bytes=999-') {
    res.statusCode = 416; res.setHeader('content-range', `bytes */${content.length}`); res.end(); return
  }
  if (req.headers.range) {
    res.statusCode = 206; res.setHeader('content-range', `bytes 1-2/${content.length}`); res.end(content.slice(1, 3)); return
  }
  res.end(content)
}

describe('S3对象存储实际适配', () => {
  it('未知长度的流以明确Content-Length上传，兼容拒绝无长度请求的S3', async () => {
    let received = ''
    await probe((req, res) => {
      if (!req.headers['content-length']) { res.statusCode = 411; res.end(); return }
      req.setEncoding('utf8')
      req.on('data', chunk => { received += chunk })
      req.on('end', () => { res.setHeader('etag', '"fixture"'); res.end() })
    }, async storage => {
      await storage.put('photo', new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('photo'))
        controller.close()
      } }), 'image/jpeg')
    })
    expect(received).toBe('photo')
  })

  it('超过5MiB的流分段上传，每段具有长度并完成合并', async () => {
    const sizes: number[] = []
    let completed = false
    await probe((req, res) => {
      const url = new URL(req.url!, 'http://fixture')
      res.setHeader('content-type', 'application/xml')
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        res.end('<InitiateMultipartUploadResult><Bucket>bucket</Bucket><Key>video</Key><UploadId>fixture</UploadId></InitiateMultipartUploadResult>')
        return
      }
      let size = 0
      req.on('data', chunk => { size += chunk.length })
      req.on('end', () => {
        if (req.method === 'PUT') {
          expect(Number(req.headers['content-length'])).toBe(size)
          sizes.push(size)
          res.setHeader('etag', '"part"')
          res.end()
        } else {
          completed = true
          res.end('<CompleteMultipartUploadResult><Bucket>bucket</Bucket><Key>video</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>')
        }
      })
    }, async storage => {
      await storage.put('video', new Blob([new Uint8Array(6 * 1024 * 1024)]).stream(), 'video/mp4')
    })
    expect(sizes).toEqual([5 * 1024 * 1024, 1024 * 1024])
    expect(completed).toBe(true)
  })

  it('上传期限取消真实PUT，失败返回后不再等待迟到响应', async () => {
    let putStarted = false
    let connectionClosed!: () => void
    const closed = new Promise<void>(resolve => { connectionClosed = resolve })
    await probe((req, res) => {
      putStarted = true
      req.resume()
      res.on('close', connectionClosed)
      // 保持响应未完成，观察真正的传输取消。
    }, async storage => {
      await expect(storage.put('photo', new Blob(['photo']).stream(), 'image/jpeg')).rejects.toMatchObject({ name: 'AbortError' })
      await closed
      expect(putStarted).toBe(true)
    }, 200)
  })

  it('分段上传及清理同时失败时保留上传主错误并记录清理错误', async () => {
    const cleanupError = new S3ServiceException({ name: 'CleanupDenied', message: 'cleanup fixture', $fault: 'client', $metadata: { httpStatusCode: 403 } })
    const uploadError = new S3ServiceException({ name: 'PartFailed', message: 'part fixture', $fault: 'server', $metadata: {} })
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await probe((_req, res) => res.end(), async (storage, client) => {
        client.middlewareStack.add(() => async args => {
          const input = args.input as { UploadId?: string; PartNumber?: number }
          if (input.PartNumber) throw uploadError
          if (input.UploadId) throw cleanupError
          return { response: {}, output: { UploadId: 'fixture', $metadata: {} } }
        }, { step: 'initialize', name: 'multipartFailure' })
        await expect(storage.put('video', new Blob([new Uint8Array(6 * 1024 * 1024)]).stream(), 'video/mp4')).rejects.toBe(uploadError)
      })
      expect(diagnostics).toHaveBeenCalledWith('S3 multipart cleanup failed', { status: 403 })
    } finally { diagnostics.mockRestore() }
  })

  it.each(['complete', 'etag'])('分段失败阶段 %s 只取消一次且保留主错误', async stage => {
    const calls: string[] = []
    const completeError = new Error('fixture complete failure')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await probe((_req, res) => res.end(), async (storage, client) => {
        client.middlewareStack.add(() => async args => {
          const input = args.input as { UploadId?: string; PartNumber?: number; MultipartUpload?: unknown }
          if (input.PartNumber) return { response: {}, output: { ETag: stage === 'etag' ? undefined : 'fixture', $metadata: {} } }
          if (input.MultipartUpload) throw completeError
          if (input.UploadId) {
            calls.push(input.UploadId)
            if (stage === 'etag') throw new Error('fixture cleanup failure')
            return { response: {}, output: { $metadata: {} } }
          }
          return { response: {}, output: { UploadId: 'fixture', $metadata: {} } }
        }, { step: 'initialize', name: 'multipartFinalizationFailure' })
        const uploaded = storage.put('video', new Blob([new Uint8Array(6 * 1024 * 1024)]).stream(), 'video/mp4')
        if (stage === 'complete') await expect(uploaded).rejects.toBe(completeError)
        else await expect(uploaded).rejects.toThrow(/etag/i)
      })
      expect(calls).toEqual(['fixture'])
    } finally { log.mockRestore() }
  })

  it('通过SDK读取本机S3响应而非返回缺失', async () => {
    await probe(endpoint, async storage => {
      const object = await storage.get('video')
      expect(object).not.toBeNull()
      expect(object?.size).toBe(5); expect(object?.contentType).toBe('video/mp4')
      expect(await new Response(object!.body).text()).toBe('video')
      expect(await storage.get('missing')).toBeNull()
      expect(await storage.head('missing')).toBeNull()
      const head = await storage.head('video')
      expect(head?.size).toBe(5); expect(head?.headers.get('etag')).toBe('"frozen"')
    })
  })

  it('共用HTTP响应保留Range、下载、HEAD、304和404', async () => {
    await probe(endpoint, async storage => {
      const whole = await serveStoredObject(storage, 'video', request(), options)
      expect(whole.status).toBe(200); expect(await whole.text()).toBe('video')
      expect(whole.headers.get('content-disposition')).toBe('attachment; filename="video.mp4"')
      expect(whole.headers.get('cache-control')).toBe('private, no-store')
      const range = await serveStoredObject(storage, 'video', request({ range: 'bytes=1-2' }), options)
      expect(range.status).toBe(206); expect(await range.text()).toBe('id')
      expect(range.headers.get('content-range')).toBe('bytes 1-2/5'); expect(range.headers.get('content-length')).toBe('2')
      const head = await serveStoredObject(storage, 'video', request(undefined, 'HEAD'), options)
      expect(head.status).toBe(200); expect(head.body).toBeNull(); expect(head.headers.get('content-length')).toBe('5')
      const unchanged = await serveStoredObject(storage, 'video', request({ 'if-none-match': '"frozen"' }), options)
      expect(unchanged.status).toBe(304); expect(unchanged.body).toBeNull(); expect(unchanged.headers.get('etag')).toBe('"frozen"')
      expect((await serveStoredObject(storage, 'missing', request(), options)).status).toBe(404)
      const precondition = await serveStoredObject(storage, 'video', request({ 'if-match': '"wrong"' }), options)
      expect(precondition.status).toBe(412)
    })
  })

  it('流式PUT、编码键和DELETE实际到达HTTP，不拼接完整对象', async () => {
    const received: { method: string; path: string; body: string; contentType: string | undefined }[] = []
    await probe((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
      req.on('end', () => {
        received.push({ method: req.method!, path: req.url!.split('?')[0], body: Buffer.concat(chunks).toString(), contentType: req.headers['content-type'] })
        res.statusCode = req.method === 'DELETE' ? 204 : 200; res.end()
      })
    }, async storage => {
      let pulls = 0
      const body = new ReadableStream<Uint8Array>({ async pull(controller) {
        if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('part-one'))
        // 小对象由SDK缓冲后以已知长度提交。
        else if (pulls === 2) { controller.enqueue(new TextEncoder().encode('-two')) }
        else controller.close()
      } })
      await storage.put('猫 +.mp4', body, 'video/mp4')
      await storage.delete('猫 +.mp4')
    })
    expect(received.map(item => item.method)).toEqual(['PUT', 'DELETE'])
    expect(received.every(item => item.path === '/bucket/%E7%8C%AB%20%2B.mp4')).toBe(true)
    expect(received[0].body).toBe('part-one-two'); expect(received[0].contentType).toBe('video/mp4')
  })

  it('真实下载流取消中断上游未结束连接', async () => {
    let resolveClosed: () => void = () => { throw new Error('Missing close observer') }
    const closed = new Promise<void>(resolve => { resolveClosed = resolve })
    let interrupted = false
    await probe((_req, res) => {
      res.on('close', () => { interrupted = !res.writableFinished; resolveClosed() })
      res.writeHead(200, { 'content-length': '1000000' }); res.write('first')
    }, async storage => {
      const object = await storage.get('stream'), reader = object!.body.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
      await reader.cancel('stopped'); await closed; expect(interrupted).toBe(true)
    })
  })

  it('真实HTTP正文中断使读取失败，不伪装空对象', async () => {
    let breakConnection: () => void = () => { throw new Error('Missing response') }
    await probe((_req, res) => {
      res.writeHead(200, { 'content-length': '1000000' }); res.write('first')
      breakConnection = () => res.destroy()
    }, async storage => {
      const object = await storage.get('broken'), reader = object!.body.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
      breakConnection()
      await expect(reader.read()).rejects.toBeInstanceOf(Error)
    })
  })

  it('空key仍实际委派SDK，不被适配器静默跳过', async () => {
    const paths: string[] = []
    await probe((req, res) => { paths.push(`${req.method}:${req.url!.split('?')[0]}`); endpoint(req, res) }, async storage => {
      const object = await storage.get('')
      expect(await new Response(object!.body).text()).toBe('video')
      await storage.delete('')
    })
    expect(paths).toEqual(['GET:/bucket/', 'DELETE:/bucket/'])
  })

  it('缺长度和非法范围作为协议错误抛出，不返回伪造零字节或错误206', async () => {
    await probe((req, res) => {
      if (req.headers.range) { res.statusCode = 206; res.setHeader('content-range', 'bytes 4-2/5') }
      res.write('first'); res.end()
    }, async storage => {
      await expect(storage.get('video')).rejects.toThrow('Invalid S3 Content-Length')
      await expect(storage.getHttp('video', new Headers({ range: 'bytes=1-2' }))).rejects.toThrow('Invalid S3 Content-Range')
    })
  })

  for (const validator of ['"current"', '"old"', 'W/"current"', '', 'Wed, 21 Oct 2015 07:28:00 GMT']) {
    it(`If-Range ${validator}只让强ETag精确匹配返回部分流`, async () => {
      await probe(rangeEndpoint, async storage => {
        const response = await serveStoredObject(storage, 'video', request({ range: 'bytes=1-2', 'if-range': validator }), options)
        const matched = validator === '"current"'
        expect(response.status).toBe(matched ? 206 : 200)
        expect(await response.text()).toBe(matched ? 'id' : 'video')
        expect(response.headers.get('content-range')).toBe(matched ? 'bytes 1-2/5' : null)
      })
    })
  }

  it('原前置条件先于If-Range，HEAD无正文，无Range时忽略If-Range', async () => {
    await probe(rangeEndpoint, async storage => {
      for (const [headers, status] of [
        [{ range: 'bytes=1-2', 'if-range': '"old"', 'if-match': '"wrong"' }, 412],
        [{ range: 'bytes=1-2', 'if-range': '"old"', 'if-none-match': '"current"' }, 304],
        [{ 'if-range': '"current"' }, 200],
      ] as const) {
        const response = await serveStoredObject(storage, 'video', request(headers, 'HEAD'), options)
        expect(response.status).toBe(status); expect(response.body).toBeNull()
      }
      for (const validator of ['"current"', '"old"']) {
        const response = await serveStoredObject(storage, 'video', request({ range: 'bytes=1-2', 'if-range': validator }, 'HEAD'), options)
        expect(response.status).toBe(validator === '"current"' ? 206 : 200)
        expect(response.body).toBeNull()
      }
    })
  })

  it('If-Range不匹配时取消未结束partial，返回新的完整流', async () => {
    let resolveClosed: () => void = () => { throw new Error('Missing close observer') }
    const closed = new Promise<void>(resolve => { resolveClosed = resolve })
    let interrupted = false
    await probe((req, res) => {
      if (!req.headers.range) { rangeEndpoint(req, res); return }
      res.on('close', () => { interrupted = !res.writableFinished; resolveClosed() })
      res.writeHead(206, { etag: '"current"', 'content-range': 'bytes 0-99999/100000', 'content-length': '100000' })
      res.write('first')
    }, async storage => {
      const response = await serveStoredObject(storage, 'video', request({ range: 'bytes=0-99999', 'if-range': '"old"' }), options)
      expect(response.status).toBe(200); expect(await response.text()).toBe('video')
      await closed; expect(interrupted).toBe(true)
    })
  })

  it('真实416给出总长，不匹配If-Range即使范围无效仍返回200', async () => {
    await probe(rangeEndpoint, async storage => {
      for (const validator of [null, '"old"', '"current"']) {
        const headers = new Headers({ range: 'bytes=999-' })
        if (validator !== null) headers.set('if-range', validator)
        const response = await serveStoredObject(storage, 'video', request(headers), options)
        expect(response.status).toBe(validator === '"old"' ? 200 : 416)
        expect(response.headers.get('content-range')).toBe(validator === '"old"' ? null : 'bytes */5')
        expect(await response.text()).toBe(validator === '"old"' ? 'video' : '')
      }
    })
  })

  for (const pinFails of [false, true]) it(`初416后对象增长重新执行范围，内部固定失败=${pinFails}有界退回完整读取`, async () => {
    const observed: { range: string | null; match: string | null }[] = []
    await probe((req, res) => {
      observed.push({ range: req.headers.range ?? null, match: req.headers['if-match'] ?? null })
      if (observed.length === 1) { rangeEndpoint(req, res, '"before"'); return }
      if (observed.length === 3) {
        if (pinFails) { res.statusCode = 412; res.end(); return }
        res.writeHead(206, { etag: '"current"', 'content-range': 'bytes 999-1004/1005', 'content-length': '6' }); res.end('aaaaaa'); return
      }
      rangeEndpoint(req, res, '"current"', 'a'.repeat(1005))
    }, async storage => {
      const response = await serveStoredObject(storage, 'video', request({ range: 'bytes=999-', 'if-range': '"current"', 'if-match': '*' }), options)
      expect(response.status).toBe(pinFails ? 200 : 206)
      expect((await response.text()).length).toBe(pinFails ? 1005 : 6)
    })
    expect(observed).toEqual([{ range: 'bytes=999-', match: '*' }, { range: null, match: '*' },
      { range: 'bytes=999-', match: '"current"' }, ...(pinFails ? [{ range: null, match: '*' }] : [])])
  })

  it('416缺失真实总长不能伪造bytes */0', async () => {
    await probe((_req, res) => { res.statusCode = 416; res.end() }, async storage => {
      await expect(storage.getHttp('video', new Headers({ range: 'bytes=999-' }))).rejects.toThrow('Invalid S3 unsatisfied Content-Range')
    })
  })

  it('未知SDK异常原对象和stack通过get/head/getHttp/put/delete上抛', async () => {
    await probe(endpoint, async (storage, client) => {
      const error = new S3ServiceException({ name: 'AccessDenied', message: 'fixture denied', $fault: 'client', $metadata: { httpStatusCode: 403 } })
      const stack = error.stack
      // 在SDK中间件抛真实SDK异常，观察适配器保留身份，不假造底层成功响应。
      client.middlewareStack.add(() => async () => { throw error }, { step: 'initialize', name: 'fixtureFailure' })
      await expect(storage.get('video')).rejects.toBe(error)
      await expect(storage.head('video')).rejects.toBe(error)
      await expect(storage.getHttp('video', new Headers())).rejects.toBe(error)
      const body = new Blob(['video']).stream()
      await expect(storage.put('video', body, 'video/mp4')).rejects.toBe(error)
      await expect(storage.delete('video')).rejects.toBe(error)
      expect(error.stack).toBe(stack)
    })
  })
})


it('正常持续超过3秒的PUT仍成功，普通HEAD仍受3秒预算限制', async () => {
  await probe((req, res) => {
    req.resume()
    if (req.method === 'HEAD') return // 连接保持，不返回响应。
    req.on('end', () => { setTimeout(() => res.end(), 3500) })
  }, async storage => {
    let timer: ReturnType<typeof setInterval> | undefined
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      let count = 0
      timer = setInterval(() => {
        controller.enqueue(new Uint8Array([1]))
        if (++count === 5) { clearInterval(timer); controller.close() }
      }, 800)
    }, cancel() { clearInterval(timer) } })
    try {
      await expect(storage.put('slow-video', body, 'video/mp4')).resolves.toBeUndefined()
      await expect(storage.head('blackhole')).rejects.toMatchObject({ name: 'TimeoutError' })
    } finally { clearInterval(timer) }
  // 放宽socket停滞限制，独立验证上传请求期限与普通HEAD期限。
  }, 300_000, 10_000)
}, 15000)
