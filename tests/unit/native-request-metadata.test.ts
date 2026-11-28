import { expect, it } from 'vitest'
import { createNativeRequestMetadata } from '../../src/runtime/native-request-metadata'

it('默认只有实际socket可信，伪CF/XFF/XRealIP不能替换直连来源', () => {
  const metadata = createNativeRequestMetadata(), request = new Request('http://localhost', { headers: {
    'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.2', 'x-real-ip': '198.51.100.3', 'cf-ipcountry': 'US' } })
  expect(metadata.read(request)).toEqual({ clientIp: null, country: null })
  metadata.capture(request, '::ffff:127.0.0.1')
  expect(metadata.read(request)).toEqual({ clientIp: '127.0.0.1', country: null })
})
it('显式代理仅信合法单IP且缺失不回退代理loopback，未知国家不猜值', () => {
  const metadata = createNativeRequestMetadata(['127.0.0.1'])
  for (const value of [null, '127.0.0.1, 198.51.100.1', 'invalid']) {
    const request = new Request('http://localhost', { headers: value === null ? {} : { 'x-real-ip': value } })
    metadata.capture(request, '127.0.0.1'); expect(metadata.read(request)).toEqual({ clientIp: null, country: null })
  }
  const request = new Request('http://localhost', { headers: { 'x-real-ip': '2001:db8::1' } })
  metadata.capture(request, '127.0.0.1'); expect(metadata.read(request)).toEqual({ clientIp: '2001:db8::1', country: null })
  metadata.capture(request, '198.51.100.9'); expect(metadata.read(request).clientIp).toBe('198.51.100.9')
  expect(() => createNativeRequestMetadata(['*'])).toThrow('Invalid trusted proxy address')
})
