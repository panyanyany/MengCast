import { describe, expect, it } from 'vitest'
import { serveStoredObject } from '../../src/server/media'
import { serveR2Object } from '../../src/server/platform/workers-media'
import { createCloudflareStorage } from '../../src/server/platform/cloudflare-storage'
import type { HttpStoredObject } from '../../src/server/platform/storage'

/** 用真实字节流隔离平台网络，不模拟Response或流取消。 */
function stored(range?: HttpStoredObject['range']): HttpStoredObject {
  return { body: new Blob(['video']).stream(), size: 5,
    headers: new Headers({ 'content-type': 'video/mp4', etag: '"etag"' }), range }
}
const request = (headers?: HeadersInit, method = 'GET') => new Request('https://example.com', { headers, method })
const options = { cacheControl: 'private, no-store', downloadName: 'movie.mp4' }

describe('对象流HTTP契约', () => {
  it('HEAD保留长度和元数据，取消上游且不返回正文', async () => {
    const cancellations: unknown[] = []
    const body = new ReadableStream<Uint8Array>({ cancel(reason) { cancellations.push(reason) } })
    // 只隔离R2边界；正文使用真实Web流观测取消行为。
    const bucket = { async get() { return { body, size: 5, httpEtag: '"etag"',
      writeHttpMetadata(headers: Headers) { headers.set('content-type', 'video/mp4') } } } } as unknown as R2Bucket
    const response = await serveR2Object(bucket, '', new Request('https://example.com', { method: 'HEAD' }),
      { cacheControl: 'private, no-store' })
    expect(response.body).toBeNull()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('5')
    expect(cancellations).toHaveLength(1)
  })

  it('缺失对象返回404；普通正文、元数据和下载头保持', async () => {
    expect((await serveStoredObject({ async getHttp() { return null } }, '', request(), options)).status).toBe(404)
    const response = await serveStoredObject({ async getHttp() { return stored() } }, '', request(), options)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('video')
    expect(Object.fromEntries(response.headers)).toMatchObject({ 'content-type': 'video/mp4', etag: '"etag"',
      'content-length': '5', 'accept-ranges': 'bytes', 'cache-control': 'private, no-store',
      'content-disposition': 'attachment; filename="movie.mp4"' })
  })

  for (const [range, expected] of [
    [{ offset: 1, length: 2 }, 'bytes 1-2/5'],
    [{ offset: 3 }, 'bytes 3-4/5'],
    [{ suffix: 2 }, 'bytes 3-4/5'],
  ] as const) it(`范围${expected}保留平台计算的边界`, async () => {
    const object = stored(range)
    object.body = new Blob(['id']).stream()
    const response = await serveStoredObject({ async getHttp() { return object } }, '',
      request({ range: 'bytes=1-2' }), options)
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe(expected)
    expect(response.headers.get('content-length')).toBe('2')
    expect(await response.text()).toBe('id')
  })

  it('无请求Range不采用对象range；条件无正文保持304', async () => {
    const ordinary = await serveStoredObject({ async getHttp() { return stored({ offset: 1, length: 2 }) } }, '', request(), options)
    expect(ordinary.status).toBe(200)
    expect(ordinary.headers.get('content-range')).toBeNull()
    const unchanged = await serveStoredObject({ async getHttp() { return { ...stored(), body: null } } }, '',
      request({ 'if-none-match': '"etag"' }), options)
    expect(unchanged.status).toBe(304)
    expect(unchanged.body).toBeNull()
    expect(unchanged.headers.get('etag')).toBe('"etag"')
  })

  it('读取取消传到上游，读取失败保留原错误', async () => {
    const reason = new Error('client disconnected'), cancellations: unknown[] = []
    const object = stored()
    object.body = new ReadableStream({ cancel(value) { cancellations.push(value) } })
    const response = await serveStoredObject({ async getHttp() { return object } }, '', request(), options)
    await response.body!.cancel(reason)
    expect(cancellations).toEqual([reason])
    object.body = new ReadableStream({ start(controller) { controller.error(reason) } })
    const broken = await serveStoredObject({ async getHttp() { return object } }, '', request(), options)
    await expect(broken.arrayBuffer()).rejects.toBe(reason)
  })

  it('HEAD范围返回206且取消，取消错误不吞掉', async () => {
    const reason = new Error('cancel failed'), object = stored({ offset: 1, length: 2 })
    let cancellations = 0
    object.body = new ReadableStream({ cancel() { cancellations++ } })
    const response = await serveStoredObject({ async getHttp() { return object } }, '',
      request({ range: 'bytes=1-2' }, 'HEAD'), options)
    expect(response.status).toBe(206)
    expect(response.body).toBeNull()
    expect(response.headers.get('content-range')).toBe('bytes 1-2/5')
    expect(cancellations).toBe(1)
    object.body = new ReadableStream({ cancel() { throw reason } })
    await expect(serveStoredObject({ async getHttp() { return object } }, '', request(undefined, 'HEAD'), options)).rejects.toBe(reason)
  })

  it('R2适配原样传递条件headers、普通get、流put/delete与空key', async () => {
    const calls: unknown[] = [], body = new Blob(['video']).stream()
    const bucket = { async get(...args: unknown[]) {
      calls.push(['get', ...args])
      return { body, size: 5, httpEtag: '"etag"', httpMetadata: { contentType: 'video/mp4' },
        writeHttpMetadata(headers: Headers) { headers.set('content-type', 'video/mp4') } }
    }, async put(...args: unknown[]) { calls.push(['put', ...args]) },
    async delete(...args: unknown[]) { calls.push(['delete', ...args]) } } as unknown as R2Bucket
    const storage = createCloudflareStorage(bucket), headers = new Headers({ range: 'bytes=1-2', 'if-match': '"etag"' })
    const http = await storage.getHttp('', headers)
    expect(http?.body).toBe(body)
    expect(http?.headers.get('etag')).toBe('"etag"')
    expect(await storage.get('')).toEqual({ body, size: 5, contentType: 'video/mp4' })
    await storage.put('', body, 'video/mp4')
    await storage.delete('')
    expect(calls).toEqual([['get', '', { range: headers, onlyIf: headers }], ['get', ''],
      ['put', '', body, { httpMetadata: { contentType: 'video/mp4' } }], ['delete', '']])
  })

  it('R2无对象/无正文正确映射，所有存储未知错误保留身份和stack', async () => {
    let result: unknown = null
    const failure = new Error('storage offline'), stack = failure.stack
    const bucket = { async get() { return result }, async put() { throw failure }, async delete() { throw failure } } as unknown as R2Bucket
    const storage = createCloudflareStorage(bucket)
    expect(await storage.get('')).toBeNull()
    expect(await storage.getHttp('', new Headers())).toBeNull()
    result = { size: 5, httpEtag: '"etag"', writeHttpMetadata() {} }
    expect((await storage.getHttp('', new Headers()))?.body).toBeNull()
    await expect(storage.put('', new Blob([]).stream(), 'video/mp4')).rejects.toBe(failure)
    await expect(storage.delete('')).rejects.toBe(failure)
    const broken = createCloudflareStorage({ async get() { throw failure } } as unknown as R2Bucket)
    await expect(broken.get('')).rejects.toBe(failure)
    await expect(serveStoredObject(broken, '', request(), options)).rejects.toBe(failure)
    expect(failure.stack).toBe(stack)
  })
})
