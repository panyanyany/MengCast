import { staticArtifactPages } from '../../src/shared/static-artifact-pages'
import { afterEach, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeStaticHeaderManifest } from '../../src/build/static-artifacts'
import { createStaticHandler } from '../../src/runtime/static-handler'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function host() {
  const root = await mkdtemp(join(tmpdir(), 'static-host-'))
  roots.push(root)
  for (const page of staticArtifactPages()) {
    const file = join(root, page.file)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '<html><script>console.log("图😀")</script></html>')
  }
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, 'assets/app.js'), 'export const ready = true')
  await writeStaticHeaderManifest(root, 'https://api.example')
  return { root, handle: await createStaticHandler(root) }
}
it('私深路径不跳转且保可信逐页头，HEAD不带HTML正文', async () => {
  const { handle } = await host(), request = new Request('https://site.example/zh/dashboard/orders/order-1?ref=keep')
  const response = await handle(request)
  expect(response?.status).toBe(200)
  expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  expect(response?.headers.get('location')).toBeNull()
  expect(response?.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
  expect(response?.headers.get('Cache-Control')).toBe('private, no-store')
  expect(response?.headers.get('Content-Security-Policy-Report-Only')).toContain("'sha256-J3+N8/MgnbXEZsKJenWz4mbeqZuqqkqXiDhYDT1TM58='")
  const head = await handle(new Request(request.url, { method: 'HEAD' }))
  expect(await head?.text()).toBe('')
  expect(head?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  expect(head?.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  expect(head?.headers.get('content-length')).toBe(response?.headers.get('content-length'))
  expect((await handle(new Request('https://site.example/pricing')))?.headers.get('X-Robots-Tag')).toBeNull()
})
it('API/media/share/SEO交回真实后端，未知与资源缺失绝不回SPA', async () => {
  const { handle } = await host()
  for (const path of ['/api/me', '/media/object', '/s/script.js', '/i/photo', '/v/share', '/zh/v/share', '/robots.txt', '/sitemap.xml', '/llms.txt']) expect(await handle(new Request(`https://site.example${path}`))).toBeNull()
  for (const path of ['/missing', '/dashboard/unknown', '/assets/missing.js', '/assets/app.js.map', '/_headers', '/wrangler.json', '/assets/%2e%2e/secret']) expect((await handle(new Request(`https://site.example${path}`)))?.status).toBe(404)
  expect((await handle(new Request('https://site.example/pricing', { method: 'POST' })))?.status).toBe(405)
})
it('资源MIME/缓存遵循成熟_headers，拒绝symlink而原文件不泄露', async () => {
  const { root, handle } = await host()
  const response = await handle(new Request('https://site.example/assets/app.js'))
  expect(response?.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  expect(response?.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  expect(await response?.text()).toBe('export const ready = true')
  await symlink(join(root, 'index.html'), join(root, 'assets/alias.js'))
  expect((await handle(new Request('https://site.example/assets/alias.js')))?.status).toBe(404)
  expect(await readFile(join(root, 'index.html'), 'utf8')).toContain('图😀')
})
