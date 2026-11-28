import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { S3Client, S3ServiceException } from '@aws-sdk/client-s3'
import { describe, expect, it } from 'vitest'
import { createS3Storage } from '../../src/server/platform/s3-storage'
import { createCloudflareStorage } from '../../src/server/platform/cloudflare-storage'

/** 原生SDK连接本机HTTP XML端点，不访问外部S3；成功失败均关闭连接。 */
async function probe(handle: (req: IncomingMessage, res: ServerResponse) => void,
  run: (storage: ReturnType<typeof createS3Storage>, client: S3Client) => Promise<void>) {
  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing storage list probe address')
  const client = new S3Client({ endpoint: `http://127.0.0.1:${address.port}`, region: 'auto', forcePathStyle: true,
    maxAttempts: 1, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } })
  try { await run(createS3Storage(client, 'bucket'), client) } finally {
    client.destroy()
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
}

/** XML仅给预知协议字段，不执行被测分页或过滤逻辑。 */
function xml(body: string) {
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${body}</ListBucketResult>`
}

/** R2结构替身只验证绑定适配；真实R2列表证据由后继Workers负责。 */
function r2(list: (input: R2ListOptions) => Promise<unknown>) {
  return createCloudflareStorage({ list } as unknown as R2Bucket)
}

describe('有界对象列表适配', () => {
  it('S3真实ListObjectsV2两页原样传Prefix/cursor/90，末页NULL，保留特殊和空key', async () => {
    const requests: URL[] = [], prefix = "uploads/图'像😀/", cursor = 'opaque +/=令牌'
    await probe((req, res) => {
      requests.push(new URL(req.url!, 'http://localhost'))
      res.setHeader('content-type', 'application/xml')
      res.end(xml(requests.length === 1
        ? `<IsTruncated>true</IsTruncated><KeyCount>2</KeyCount><Contents><Key>uploads/图&apos;像😀/a&amp;b</Key></Contents><Contents><Key></Key></Contents><NextContinuationToken>${cursor}</NextContinuationToken>`
        : '<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount>'))
    }, async storage => {
      expect(await storage.list({ prefix, limit: 90 })).toEqual({ keys: ["uploads/图'像😀/a&b", ''], nextCursor: cursor })
      expect(await storage.list({ prefix, cursor, limit: 90 })).toEqual({ keys: [], nextCursor: null })
      expect(requests).toHaveLength(2)
      for (const request of requests) {
        expect(request.pathname).toBe('/bucket/')
        expect(request.searchParams.get('list-type')).toBe('2')
        expect(request.searchParams.get('prefix')).toBe(prefix)
        expect(request.searchParams.get('max-keys')).toBe('90')
        expect(request.searchParams.has('delimiter')).toBe(false)
      }
      expect(requests[0]!.searchParams.has('continuation-token')).toBe(false)
      expect(requests[1]!.searchParams.get('continuation-token')).toBe(cursor)
    })
  })

  it('R2传真实list参数并保留90对象、opaque cursor及末页空列表', async () => {
    const calls: R2ListOptions[] = [], keys = Array.from({ length: 90 }, (_, i) => `outputs/owner/${i}`)
    const storage = r2(async input => {
      calls.push(input)
      return calls.length === 1 ? { objects: keys.map(key => ({ key })), truncated: true, cursor: 'opaque-r2' }
        : { objects: [], truncated: false }
    })
    expect(await storage.list({ prefix: 'outputs/', limit: 90 })).toEqual({ keys, nextCursor: 'opaque-r2' })
    expect(await storage.list({ prefix: 'outputs/', cursor: 'opaque-r2', limit: 90 })).toEqual({ keys: [], nextCursor: null })
    expect(calls).toEqual([{ prefix: 'outputs/', limit: 90 }, { prefix: 'outputs/', cursor: 'opaque-r2', limit: 90 }])
  })

  for (const body of [
    '<IsTruncated>true</IsTruncated><KeyCount>0</KeyCount>',
    '<IsTruncated>true</IsTruncated><KeyCount>0</KeyCount><NextContinuationToken></NextContinuationToken>',
    '<KeyCount>0</KeyCount>',
    '<IsTruncated>false</IsTruncated><KeyCount>-1</KeyCount>',
    '<IsTruncated>false</IsTruncated><KeyCount>2</KeyCount><Contents><Key>one</Key></Contents>',
    '<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents><Size>1</Size></Contents>',
    '<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount>',
    '<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount><NextContinuationToken>unexpected</NextContinuationToken>',
    `<IsTruncated>false</IsTruncated><KeyCount>91</KeyCount>${'<Contents><Key>extra</Key></Contents>'.repeat(91)}`,
  ]) it(`S3坏分页XML明确失败：${body.slice(0, 55)}`, async () => {
    await probe((_req, res) => { res.setHeader('content-type', 'application/xml'); res.end(xml(body)) }, async storage => {
      await expect(storage.list({ prefix: 'outputs/', limit: 90 })).rejects.toThrow('Invalid object list')
    })
  })

  for (const page of [
    null, {}, { objects: [null], truncated: false }, { objects: null, truncated: false }, { objects: [], truncated: 'false' },
    { objects: [{}], truncated: false }, { objects: [{ key: 1 }], truncated: false },
    { objects: [], truncated: true }, { objects: [], truncated: true, cursor: '' },
    { objects: [], truncated: false, cursor: 'unexpected' },
    { objects: Array.from({ length: 91 }, () => ({ key: 'extra' })), truncated: false },
  ]) it(`R2坏分页结构明确失败：${JSON.stringify(page).slice(0, 65)}`, async () => {
    await expect(r2(async () => page).list({ prefix: 'uploads/', limit: 90 })).rejects.toThrow('Invalid object list')
  })

  it('只允许90，不向S3或R2发出其它limit请求', async () => {
    let calls = 0
    await probe((_req, res) => { calls++; res.end(xml('<IsTruncated>false</IsTruncated><KeyCount>0</KeyCount>')) }, async storage => {
      // @ts-expect-error 明确测试运行时拒绝非90数量，生产类型仅允许90。
      await expect(storage.list({ prefix: 'uploads/', limit: 91 })).rejects.toThrow('Invalid object list limit')
    })
    const storage = r2(async () => { calls++; return { objects: [], truncated: false } })
    // @ts-expect-error 明确测试运行时拒绝非90数量，生产类型仅允许90。
    await expect(storage.list({ prefix: 'uploads/', limit: 89 })).rejects.toThrow('Invalid object list limit')
    expect(calls).toBe(0)
  })

  it('S3未知SDK错误保留同一对象与stack，不降级空页', async () => {
    await probe((_req, res) => { res.statusCode = 500; res.end() }, async (storage, client) => {
      const error = new S3ServiceException({ name: 'AccessDenied', message: 'fixture denied', $fault: 'client',
        $metadata: { httpStatusCode: 403 } }), stack = error.stack
      client.middlewareStack.add(() => async () => { throw error }, { step: 'initialize', name: 'listFailure' })
      expect(await storage.list({ prefix: 'uploads/', limit: 90 }).catch((error: unknown) => error)).toBe(error)
      expect(error.stack).toBe(stack)
    })
  })

  it('R2原始故障保留Error/stack，不降级空页', async () => {
    const error = new Error('R2 list unavailable'), stack = error.stack
    expect(await r2(async () => { throw error }).list({ prefix: 'outputs/', limit: 90 })
      .catch((error: unknown) => error)).toBe(error)
    expect(error.stack).toBe(stack)
  })
})
