import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { openNativeResources } from '../../src/runtime/native-resources'
import { resourcesFixture } from './native-resources-fixture'

it('实际原生资源client支持未知长度二进制流，经SDK签名PUT后GET逐字一致', async () => {
  const f = await resourcesFixture(), bytes = Buffer.from([0, 255, 3, 10, 13, 42]), methods: string[] = []
  let stored: Buffer | undefined, native: Awaited<ReturnType<typeof openNativeResources>> | undefined
  const server = createServer((request, response) => {
    void (async () => {
      methods.push(request.method ?? '')
      if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) throw new Error('Missing actual SDK signature')
      const url = new URL(request.url ?? '/', 'http://fixture.invalid')
      if (url.searchParams.has('list-type')) {
        response.setHeader('Content-Type', 'application/xml')
        return response.end('<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>')
      }
      if (request.method === 'PUT') {
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
        stored = Buffer.concat(chunks); response.setHeader('ETag', '"fixture"'); return response.end()
      }
      if (request.method === 'GET' && stored) {
        response.setHeader('Content-Length', stored.length); response.setHeader('Content-Type', 'video/mp4'); return response.end(stored)
      }
      throw new Error('Unexpected native stream HTTP')
    })().catch(error => response.destroy(error))
  })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing stream HTTP port')
    native = await openNativeResources({ ...f.configuration, storage: { ...f.configuration.storage, endpoint: `http://127.0.0.1:${address.port}` } })
    await native.storage.put('outputs/stream.mp4', new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes.subarray(0, 2)); controller.enqueue(bytes.subarray(2)); controller.close() },
    }), 'video/mp4')
    expect(stored).toEqual(bytes)
    const result = await native.storage.get('outputs/stream.mp4'); expect(result).not.toBeNull()
    expect(Buffer.from(await new Response(result!.body).arrayBuffer())).toEqual(bytes)
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    await native.close(); expect(await f.pids()).toEqual([])
  } finally {
    try { await native?.close() } finally {
      const done = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections()
      try { await done } finally { await f.close() }
    }
  }
})
