import { expect, it } from 'vitest'
import { openNativeHttp } from '../../src/runtime/native-http'
import { createNativeRequestMetadata } from '../../src/runtime/native-request-metadata'
import { PERMISSIONS_POLICY } from '../../src/server/csp'

/** 验证真实生产HTTP出口，不在测试控制代理或伪Response里补安全头。 */
it('原生HTTP成功/HEAD/OPTIONS与原始异常500均有基础安全头，并保留严格referrer策略', async () => {
  const failure = new Error('owned-handler-failure'), errors: unknown[] = []
  const host = await openNativeHttp({ host: '127.0.0.1', port: 0, metadata: createNativeRequestMetadata(),
    onError: error => errors.push(error), handle: request => {
      const path = new URL(request.url).pathname
      if (path === '/failure') throw failure
      return new Response(request.method === 'HEAD' || request.method === 'OPTIONS' ? null : 'owned', {
        status: request.method === 'OPTIONS' ? 204 : 200,
        headers: { 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/plain', 'Content-Length': request.method === 'OPTIONS' ? '0' : '5' },
      })
    } })
  try {
    for (const [path, method, status] of [['/api/health', 'GET', 200], ['/media/video', 'HEAD', 200],
      ['/api/me', 'OPTIONS', 204], ['/failure', 'GET', 500]] as const) {
      const response = await fetch(`http://127.0.0.1:${host.port}${path}`, { method })
      expect(response.status).toBe(status)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(response.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY)
      expect(response.headers.get('referrer-policy')).toBe(status === 500 ? 'strict-origin-when-cross-origin' : 'no-referrer')
      expect(response.headers.has('content-security-policy')).toBe(false)
      expect(response.headers.has('content-security-policy-report-only')).toBe(false)
      expect(response.headers.has('strict-transport-security')).toBe(false)
      expect(await response.text()).toBe(method === 'GET' && status === 200 ? 'owned' : '')
    }
    expect(errors).toEqual([failure])
    expect(errors[0]).toBe(failure)
  } finally { await host.close() }
})
