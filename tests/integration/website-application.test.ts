import { staticArtifactPages } from '../../src/shared/static-artifact-pages'
import { expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createWebsiteApplication } from '../../src/runtime/website-application'
import { writeStaticHeaderManifest } from '../../src/build/static-artifacts'
import { setupInitialSubmission } from './submission-initial-contract'
import { createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { loadShare } from '../../src/server/shares'

/** 静态文件与真实PG分享分派；render回调是明确边界，不冒Start真实HTML验证。 */
async function files() {
  const root = await mkdtemp(join(tmpdir(), 'website-routing-'))
  for (const page of staticArtifactPages()) {
    const file = join(root, page.file); await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '<html><script>staticBody()</script></html>')
  }
  await mkdir(join(root, 'backend-assets'))
  await writeFile(join(root, 'backend-assets/app.js'), 'export {}')
  await writeStaticHeaderManifest(root, 'https://api.example')
  return root
}
it('有限静态/私壳与真实PG分享分派，保隐私302/301且网站不代理API', async () => {
  const root = await files(), h = await setupInitialSubmission('postgres', false)
  try {
    const store = createPostgresGenerationAccessStore(h.pool!), id = 'abcdefghijklmnop'
    await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/video' WHERE id='generation'")
    await store.saveShare({ generationId: 'generation', userId: 'owner', shareId: id, posterKey: null, now: '2035' })
    const render = vi.fn(async (_request: Request, context: { share: { state: string }; nonce: string }) => new Response(context.share.state))
    const app = await createWebsiteApplication({ frontendDirectory: root, dynamicClientDirectory: root, production: true,
      share: { kind: 'render', dependencies: { readShare: id => loadShare({ store }, id), render } } })
    const request = (path: string, init?: RequestInit) => app(new Request(`https://site.example${path}`, init))
    const publicPage = await request('/pricing'); expect(publicPage.status).toBe(200)
    expect(publicPage.headers.get('content-security-policy-report-only')).toContain('sha256-')
    const privatePage = await request('/dashboard/orders/order-1?keep=1')
    expect(privatePage.status).toBe(200); expect(privatePage.headers.get('location')).toBeNull()
    expect(privatePage.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(render).not.toHaveBeenCalled()
    const redirect = await request('/zh/checkout/success?order=a%26b&email=private%40example.com')
    expect(redirect.status).toBe(302); expect(redirect.headers.get('location')).toBe('/zh/checkout/success?order=a%26b')
    expect(redirect.headers.get('referrer-policy')).toBe('no-referrer')
    const canonical = await request('/pricing/?ref=kept'); expect(canonical.status).toBe(301)
    expect(canonical.headers.get('location')).toBe('/pricing?ref=kept')
    for (const path of ['//evil.example/', '/%2fevil.example/', '/%2F%2Fevil.example/', '/%5cevil.example/']) {
      const unsafe = await request(path)
      expect(unsafe.status).toBe(404); expect(unsafe.headers.get('location')).toBeNull()
    }
    expect((await request(`/v/${id}`)).status).toBe(200)
    await store.revokeShare({ generationId: 'generation', userId: 'owner', now: '2036' })
    expect((await request(`/v/${id}`)).status).toBe(404)
    for (const path of ['/api/me', '/media/private', '/missing', '/checkout/mock']) expect((await request(path)).status).toBe(404)
    expect((await request('/backend-assets/app.js')).headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  } finally { try { await h.close() } finally { await rm(root, { recursive: true, force: true }) } }
})
it('分享转发只用固定APIorigin，绝不转发身份或普通API', async () => {
  const root = await files()
  try {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('actual transport boundary', { status: 410, headers: { 'set-cookie': 'not-allowed' } }))
    const app = await createWebsiteApplication({ frontendDirectory: root, dynamicClientDirectory: root, production: true,
      share: { kind: 'forward', apiOrigin: 'https://api.example', transport } })
    const response = await app(new Request('https://site.example/zh/v/abcdefghijklmnop?x=1', { headers: { cookie: 'sid=private', authorization: 'secret', host: 'forged.example' } }))
    expect(response.status).toBe(410); expect(response.headers.get('set-cookie')).toBeNull()
    expect(transport.mock.calls[0]?.[0]?.toString()).toBe('https://api.example/zh/v/abcdefghijklmnop?x=1')
    expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get('cookie')).toBeNull()
    expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get('authorization')).toBeNull()
    expect((await app(new Request('https://site.example/api/me'))).status).toBe(404)
    expect(transport).toHaveBeenCalledTimes(1)
  } finally { await rm(root, { recursive: true, force: true }) }
})
