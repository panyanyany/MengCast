import { expect, it } from 'vitest'
import { openNativeHttp } from '../../src/runtime/native-http'
import { createNativeRequestMetadata } from '../../src/runtime/native-request-metadata'

it('真实Node TCP保状态/流/多cookie及HEAD头；实际socket来源拒绝伪造IP', async () => {
  const metadata = createNativeRequestMetadata(), errors: unknown[] = []
  const host = await openNativeHttp({ host: '127.0.0.1', port: 0, metadata, onError: error => errors.push(error), handle(request) {
    expect(metadata.read(request)).toEqual({ clientIp: '127.0.0.1', country: null })
    const headers = new Headers({ 'content-range': 'bytes 0-2/3', 'content-type': 'text/plain', 'content-length': '3' })
    headers.append('set-cookie', 'a=1; HttpOnly'); headers.append('set-cookie', 'b=2; HttpOnly')
    return new Response(request.method === 'HEAD' ? null : new Response('图').body, { status: 206, headers })
  } })
  try {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`http://127.0.0.1:${host.port}/media/video`, { method, headers: { 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.2' } })
      expect(response.status).toBe(206); expect(response.headers.get('content-range')).toBe('bytes 0-2/3')
      expect(response.headers.getSetCookie()).toEqual(['a=1; HttpOnly', 'b=2; HttpOnly'])
      expect(await response.text()).toBe(method === 'HEAD' ? '' : '图')
    }
    expect(errors).toEqual([])
  } finally { await host.close() }
})
it('关闭等待已到达请求，错误保原对象且HTTP不泄露堆栈，close同Promise', async () => {
  let entered!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  const errors: unknown[] = [], failure = new Error('private driver detail'), metadata = createNativeRequestMetadata()
  const host = await openNativeHttp({ host: '127.0.0.1', port: 0, metadata, onError: error => errors.push(error), async handle(request) {
    if (new URL(request.url).pathname === '/error') throw failure
    entered(); await gate; return new Response('finished')
  } })
  let pending: Promise<Response> | undefined
  try {
    const errorResponse = await fetch(`http://127.0.0.1:${host.port}/error`)
    expect(errorResponse.status).toBe(500); expect(await errorResponse.text()).toBe(''); expect(errors).toEqual([failure])
    pending = fetch(`http://127.0.0.1:${host.port}/waiting`)
    await reached
    const closing = host.close(); expect(host.close()).toBe(closing)
    release(); expect(await (await pending).text()).toBe('finished'); await closing
    await expect(fetch(`http://127.0.0.1:${host.port}/after`)).rejects.toThrow()
  } finally { release(); await pending; await host.close() }
})
