import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { createWebsiteRouter } from '../../src/runtime/website-router'

it('网站SEO使用真实HTTP有限转发，不泄漏客户端身份或query', async () => {
  const seen: { path: string; cookie?: string; authorization?: string }[] = []
  const server = createServer((request, response) => {
    seen.push({ path: request.url!, cookie: request.headers.cookie, authorization: request.headers.authorization })
    response.setHeader('Set-Cookie', 'upstream=private'); response.end('seo bytes')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  const app = createWebsiteRouter({ staticPage: async () => null, assets: async () => null, production: true,
    share: { kind: 'forward', apiOrigin: `http://127.0.0.1:${address.port}` } })
  try {
    for (const path of ['/robots.txt', '/sitemap.xml', '/llms.txt']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await app(new Request(`https://site.example${path}?token=private`, {
          method, headers: { Cookie: 'sid=private', Authorization: 'Bearer private' },
        }))
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(method === 'HEAD' ? '' : 'seo bytes')
        expect(response.headers.get('set-cookie')).toBeNull()
        expect(seen.at(-1)).toEqual({ path, cookie: undefined, authorization: undefined })
      }
      expect((await app(new Request(`https://site.example${path}`, { method: 'POST' }))).status).toBe(405)
    }
    const count = seen.length
    for (const path of ['/api/me', '/robots.txt/extra', '/unknown.txt', '/media/private']) {
      expect((await app(new Request(`https://site.example${path}`))).status).toBe(404)
    }
    expect(seen).toHaveLength(count)
  } finally {
    // 真正关闭连接，避免成功断言掩盖测试服务器泄漏。
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('网站邀请仅把严格ASCII码重定向到固定API，不读取资产或转发身份', async () => {
  let reached = 0
  const unexpected = async (): Promise<Response | null> => { reached++; return new Response('unexpected') }
  const app = createWebsiteRouter({ staticPage: unexpected, assets: unexpected, production: true,
    share: { kind: 'forward', apiOrigin: 'https://api.example', transport: async () => { throw new Error('Invitation must not contact API') } } })
  for (const code of ['a', 'AbC_123-xyz', 'a'.repeat(64)]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await app(new Request(`https://untrusted.example/i/${code}?next=https://evil.example&token=private`, {
        method, headers: { Cookie: 'private', Authorization: 'private' },
      }))
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(`https://api.example/i/${code}`)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('x-robots-tag')).toBe('noindex')
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(await response.text()).toBe('')
    }
  }
  const post = await app(new Request('https://site.example/i/valid', { method: 'POST' }))
  expect(post.status).toBe(405); expect(post.headers.get('allow')).toBe('GET, HEAD')
  for (const path of ['/i', '/i/', '/i/abc/extra', '/i/%41', '/i/abc%2fdef', '/i/abc%5cdef', `/i/${'a'.repeat(65)}`]) {
    expect((await app(new Request(`https://site.example${path}`))).status).toBe(404)
  }
  expect(reached).toBe(0)
})
