import { createHash } from 'node:crypto'
import { createS3OutputStorage } from '#/server/platform/s3-output-storage'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { S3Client } from '@aws-sdk/client-s3'
import { createS3Storage } from '../../src/server/platform/s3-storage'

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** 隔离本机S3协议端点；实际SDK走HTTP签名/PUT/list/delete，不当作外部对象服务验收。 */
export async function createAccountS3Fixture() {
  const objects = new Map<string, Uint8Array>()
  const contentTypes = new Map<string, string>()
  const etag = (key: string) => { const bytes = objects.get(key); return bytes ? `"${createHash('md5').update(bytes).digest('hex')}"` : undefined }
  let failDelete = false, failMethod: 'GET' | 'PUT' | undefined
  let getGate: Promise<void> | undefined
  const requests: { method: string; key: string; signed: boolean; contentType: string | undefined; prefix?: string; cursor?: string; limit?: number }[] = []
  const errors: { error: unknown; stack: string | undefined }[] = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\/?/, ''))
    requests.push({ method: request.method ?? '', key, signed: request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') ?? false, contentType: request.headers['content-type'] })
    if (request.method === failMethod) { request.resume(); response.writeHead(503, { 'Content-Type': 'application/xml' }); response.end('<Error><Code>ServiceUnavailable</Code><Message>fixture failure</Message></Error>'); return }
    if (request.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      if (request.headers['if-match'] && request.headers['if-match'] !== etag(key)) { response.writeHead(412); response.end('<Error><Code>PreconditionFailed</Code></Error>'); return }
      objects.set(key, new Uint8Array(Buffer.concat(chunks)))
      contentTypes.set(key, request.headers['content-type'] ?? 'application/octet-stream'); response.end(); return
    }
    if (request.method === 'DELETE') {
      if (failDelete) { response.writeHead(503); response.end('<Error><Code>ServiceUnavailable</Code></Error>'); return }
      objects.delete(key); contentTypes.delete(key); response.writeHead(204); response.end(); return
    }
    if (request.method === 'GET' && url.searchParams.has('list-type')) {
      const prefix = url.searchParams.get('prefix') ?? ''
      const cursor = url.searchParams.get('continuation-token') ?? undefined
      const limit = Number(url.searchParams.get('max-keys') ?? 1000)
      const all = [...objects.keys()].filter(key => key.startsWith(prefix) && (!cursor || key > cursor.slice(6))).sort()
      const keys = all.slice(0, limit), truncated = all.length > keys.length
      Object.assign(requests[requests.length - 1]!, { prefix, cursor, limit })
      response.setHeader('content-type', 'application/xml')
      response.end(`<ListBucketResult><KeyCount>${keys.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${escape(`after:${keys[keys.length - 1]}`)}</NextContinuationToken>` : ''}${keys.map(key => `<Contents><Key>${escape(key)}</Key></Contents>`).join('')}</ListBucketResult>`)
      return
    }
    if (request.method === 'GET' && getGate) await getGate
    if (request.method === 'GET' || request.method === 'HEAD') {
      const body = objects.get(key)
      if (!body) { response.writeHead(404); response.end('<Error><Code>NoSuchKey</Code></Error>'); return }
      if (request.headers['if-match'] && request.headers['if-match'] !== etag(key)) { response.writeHead(412); response.end('<Error><Code>PreconditionFailed</Code></Error>'); return }
      response.setHeader('etag', etag(key)!); response.setHeader('content-type', contentTypes.get(key) ?? 'application/octet-stream')
      const range = request.headers.range?.match(/^bytes=(\d+)-(\d+)$/)
      if (range) {
        const start = Number(range[1]), end = Number(range[2])
        response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': end - start + 1 })
        response.end(body.slice(start, end + 1)); return
      }
      response.setHeader('content-length', body.length)
      response.end(request.method === 'HEAD' ? undefined : body); return
    }
    response.writeHead(404); response.end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  const client = new S3Client({ endpoint: `http://127.0.0.1:${address.port}`, region: 'auto', forcePathStyle: true,
    maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED', credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } })
  const actual = createS3Storage(client, 'bucket')
  // 透明观测实际SDK错误，服务/HTTP必须保同对象，不以自造Error冒SDK故障。
  const storage = { ...actual, async get(key: string) { try { return await actual.get(key) } catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error } },
    async put(...args: Parameters<typeof actual.put>) { try { return await actual.put(...args) } catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error } } }
  return { storage, outputStorage: createS3OutputStorage(client,'bucket'), objects, requests, errors, endpoint: `http://127.0.0.1:${address.port}`,
    holdGets(gate: Promise<void> | undefined) { getGate = gate }, failMethod(value: 'GET' | 'PUT' | undefined) { failMethod = value }, failDeletes(value: boolean) { failDelete = value },
    async close() {
      client.destroy()
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      server.closeAllConnections(); await closed
    },
  }
}
