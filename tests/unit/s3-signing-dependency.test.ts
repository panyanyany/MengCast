import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { describe, expect, it } from 'vitest'

/** 只绑定随机本机端口；成熟SDK发出真实HTTP请求，凭据固定且不记录签名值。 */
async function withS3Probe(
  handle: (request: IncomingMessage, response: ServerResponse) => void,
  probe: (client: S3Client) => Promise<void>,
) {
  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing probe address')
  const client = new S3Client({ endpoint: `http://127.0.0.1:${address.port}`, region: 'auto',
    forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: 'local-probe-key', secretAccessKey: 'local-probe-secret' } })
  try { await probe(client) } finally {
    // 先释放SDK连接，再关闭所有本探针socket，不等待keep-alive或未读流超时。
    client.destroy()
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections()
    await closed
  }
}

describe('S3 SDK本机签名和流功能探针', () => {
  it('实际发送签名GET/HEAD/Range/PUT/DELETE，保留对象键编码和正文', async () => {
    const observed: { method: string; path: string; signed: boolean; range: string | null; body: string }[] = []
    await withS3Probe((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        observed.push({ method: request.method ?? '', path: request.url ?? '',
          signed: /^AWS4-HMAC-SHA256 Credential=.+\/auto\/s3\/aws4_request, SignedHeaders=.+, Signature=[a-f0-9]{64}$/.test(request.headers.authorization ?? ''),
          range: request.headers.range ?? null, body: Buffer.concat(chunks).toString() })
        response.setHeader('etag', '"probe-etag"')
        if (request.method === 'HEAD') {
          response.setHeader('content-length', '5')
          response.setHeader('content-type', 'video/mp4')
          response.end()
        } else if (request.method === 'GET') {
          response.statusCode = request.headers.range ? 206 : 200
          if (request.headers.range) response.setHeader('content-range', 'bytes 1-2/5')
          response.end(request.headers.range ? 'id' : 'video')
        } else { response.statusCode = request.method === 'DELETE' ? 204 : 200; response.end() }
      })
    }, async client => {
      const input = { Bucket: 'probe-bucket', Key: 'folder/猫 a+#.mp4' }
      const whole = await client.send(new GetObjectCommand(input))
      expect(whole.Body).toBeDefined()
      const reader = whole.Body!.transformToWebStream().getReader()
      const chunks: Uint8Array[] = []
      for (;;) { const next = await reader.read(); if (next.done) break; chunks.push(next.value) }
      expect(Buffer.concat(chunks).toString()).toBe('video')
      const head = await client.send(new HeadObjectCommand(input))
      expect(head.ContentLength).toBe(5)
      expect(head.ContentType).toBe('video/mp4')
      const ranged = await client.send(new GetObjectCommand({ ...input, Range: 'bytes=1-2' }))
      expect(ranged.ContentRange).toBe('bytes 1-2/5')
      expect(await ranged.Body!.transformToString()).toBe('id')
      await client.send(new PutObjectCommand({ ...input, Body: new TextEncoder().encode('new'), ContentType: 'video/mp4' }))
      await client.send(new DeleteObjectCommand(input))
    })
    expect(observed.map(item => item.method)).toEqual(['GET', 'HEAD', 'GET', 'PUT', 'DELETE'])
    expect(observed.every(item => item.signed)).toBe(true)
    expect(observed.every(item => item.path.split('?')[0] === '/probe-bucket/folder/%E7%8C%AB%20a%2B%23.mp4')).toBe(true)
    expect(observed.map(item => item.range)).toEqual([null, null, 'bytes=1-2', null, null])
    expect(observed.find(item => item.method === 'PUT')?.body).toBe('new')
  })

  it('真实未结束的下载流取消会关闭上游HTTP连接', async () => {
    let closedBeforeEnd = false
    let resolveClosed: () => void = () => { throw new Error('Probe close promise missing') }
    const closed = new Promise<void>(resolve => { resolveClosed = resolve })
    await withS3Probe((_request, response) => {
      response.on('close', () => { closedBeforeEnd = !response.writableFinished; resolveClosed() })
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '1000000' })
      response.write('first chunk')
      // 保持正文未结束，确保取消不是读完后自然关闭的假阳性。
    }, async client => {
      const object = await client.send(new GetObjectCommand({ Bucket: 'probe-bucket', Key: 'stream' }))
      const reader = object.Body!.transformToWebStream().getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first chunk')
      await reader.cancel('client stopped')
      await closed
      expect(closedBeforeEnd).toBe(true)
    })
  })
})
