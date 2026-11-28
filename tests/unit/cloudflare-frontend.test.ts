import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createWebsiteApplication } from '../../src/runtime/website-application'
import { expect, it, vi } from 'vitest'
import { staticArtifactPages } from '../../src/shared/static-artifact-pages'
import { createCloudflareFrontend } from '../../src/runtime/cloudflare-frontend'

/** 资产绑定和传输仅验证适配协议，不替代真实Workers产物验收。 */
function setup() {
  const pages = staticArtifactPages().map(page => ({ ...page, headers: {
    'Content-Security-Policy-Report-Only': "script-src 'sha256-test'", 'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=()', ...(page.path.startsWith('/_shells/') ? { 'X-Robots-Tag': 'noindex, nofollow' } : {}),
  } }))
  const fetchAssets = vi.fn(async (request: Request) => new URL(request.url).pathname === '/static-security-headers.json'
    ? Response.json({ version: 1, pages }) : new Response('built bytes'))
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response('backend bytes', { status: 410, headers: { 'Set-Cookie': 'private' } }))
  return { pages, env: { ASSETS: { fetch: fetchAssets }, SITE_URL: 'https://site.example', API_URL: 'https://api.example', APP_ENV: 'production' }, transport, fetchAssets }
}
it('资产绑定复用有限白名单和hash头，公开转发不携带身份或客户端目标', async () => {
  const h = setup(), app = await createCloudflareFrontend(h.env, h.transport)
  const response = await app(new Request('https://site.example/zh/pricing'))
  expect(response.status).toBe(200); expect(response.headers.get('content-security-policy-report-only')).toContain('sha256-test')
  for (const path of ['/zh/v/abcdefghijklmnop', '/backend-assets/app.js', '/robots.txt', '/sitemap.xml', '/llms.txt']) {
    const forwarded = await app(new Request(`https://site.example${path}`, { headers: { Cookie: 'private', Authorization: 'private', Host: 'evil.example' } }))
    expect(forwarded.status).toBe(410); expect(forwarded.headers.get('set-cookie')).toBeNull()
    const [target, init] = h.transport.mock.calls.at(-1)!
    expect(new URL(String(target)).origin).toBe('https://api.example')
    expect(new Headers(init?.headers).get('cookie')).toBeNull()
    expect(new Headers(init?.headers).get('authorization')).toBeNull()
    expect(init?.redirect).toBe('manual')
  }
  const count = h.transport.mock.calls.length
  for (const path of ['/api/me', '/media/private', '/unknown', '/backend-assets/a%2ejs', '/backend-assets/a.env']) {
    expect((await app(new Request(`https://site.example${path}`))).status).toBe(404)
  }
  expect(h.transport).toHaveBeenCalledTimes(count)
})
it('同origin拒绝转发环路，manifest失败直接报告，传输失败保留原始错误', async () => {
  const h = setup()
  await expect(createCloudflareFrontend({ ...h.env, API_URL: h.env.SITE_URL })).rejects.toThrow('distinct')
  await expect(createCloudflareFrontend({ ...h.env, ASSETS: { fetch: async () => new Response(null, { status: 404 }) } })).rejects.toThrow('manifest')
  const error = new Error('upstream connection failed'); h.transport.mockRejectedValue(error)
  const app = await createCloudflareFrontend(h.env, h.transport)
  await expect(app(new Request('https://site.example/robots.txt'))).rejects.toBe(error)
})


it('Workers和磁盘网站仅在开发时送达真实私壳，生产和预发拒绝mock结账', async () => {
  await mkdir(resolve('.tmp/static-frontend-vps-api'), { recursive: true })
  const h = setup(), root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/mock-checkout-host-'))
  try {
    await mkdir(resolve(root, '_shells')); await mkdir(resolve(root, 'backend-assets'))
    for (const locale of ['en', 'zh']) await writeFile(resolve(root, `_shells/private-${locale}.html`), `private-${locale}`)
    await writeFile(resolve(root, '_shells/admin.html'), 'admin')
    await writeFile(resolve(root, 'static-security-headers.json'), JSON.stringify({ version: 1, pages: h.pages }))
    for (const environment of ['development', 'production', 'staging']) {
      const workers = await createCloudflareFrontend({ ...h.env, APP_ENV: environment }, h.transport)
      const node = await createWebsiteApplication({ frontendDirectory: root, dynamicClientDirectory: root,
        production: environment !== 'development', share: { kind: 'forward', apiOrigin: h.env.API_URL, transport: h.transport } })
      for (const [path, locale] of [['/checkout/mock', 'en'], ['/zh/checkout/mock', 'zh']]) {
        for (const method of ['GET', 'HEAD']) {
          const url = `https://site.example${path}?order=known-order`
          for (const app of [workers, node]) {
            const response = await app(new Request(url, { method }))
            expect(response.status).toBe(environment === 'development' ? 200 : 404)
            expect(response.headers.get('location')).toBeNull()
            if (environment === 'development') {
              expect(response.headers.get('cache-control')).toBe('private, no-store')
              expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
              if (app === node) expect(await response.text()).toBe(method === 'HEAD' ? '' : `private-${locale}`)
            }
          }
        }
      }
    }
    expect(h.transport).not.toHaveBeenCalled()
  } finally { await rm(root, { recursive: true, force: true }) }
})
