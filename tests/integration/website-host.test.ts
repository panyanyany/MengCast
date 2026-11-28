import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { openWebsiteHost } from '../../src/runtime/website-host'
import { setupInitialSubmission } from './submission-initial-contract'
import { createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { loadShare } from '../../src/server/shares'

// 新鲜构建配对产物；不以手写HTML或源码Start回调代替真实网站。
beforeAll(async () => {
  const env = { ...process.env, DEPLOY_TARGET: 'vps', SITE_URL: 'https://website.synthetic', API_URL: 'https://api.synthetic' }
  for (const config of ['vite.static.config.ts', 'vite.share.config.ts']) {
    await promisify(execFile)('pnpm', ['exec', 'vite', 'build', '--config', config], { env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
  }
}, 250_000)
it('真实配对网站TCP：有限静态、私壳、分享资格/nonce/assets；driver失败500且关闭不占有DB', async () => {
  const h = await setupInitialSubmission('postgres', false), errors: unknown[] = []
  let host: Awaited<ReturnType<typeof openWebsiteHost>> | undefined, original: unknown
  try {
    const store = createPostgresGenerationAccessStore(h.pool!), id = 'abcdefghijklmnop', failing = 'ponmlkjihgfedcba'
    await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/video',completed_at='2035' WHERE id='generation'")
    expect(await store.saveShare({ generationId: 'generation', userId: 'owner', shareId: id, posterKey: `shares/${id}/poster.jpg`, now: '2035' })).toBe(true)
    host = await openWebsiteHost({ host: '127.0.0.1', port: 0, frontendDirectory: resolve('dist/frontend/client'),
      dynamicDirectory: resolve('dist/dynamic-share'), production: true, onError: error => errors.push(error),
      async readShare(shareId) {
        if (shareId === failing) {
          try { await h.pool!.query('SELECT * FROM website_missing_relation') } catch (error) { original = error; throw error }
        }
        return loadShare({ store }, shareId)
      } })
    const origin = `http://127.0.0.1:${host.port}`
    const publicPage = await fetch(origin + '/zh/pricing')
    expect(publicPage.status).toBe(200); expect(await publicPage.text()).toContain('<html')
    expect(publicPage.headers.get('content-security-policy-report-only')).toContain('sha256-')
    const privatePage = await fetch(origin + '/dashboard/orders/real-order')
    expect(privatePage.status).toBe(200); expect(privatePage.headers.get('location')).toBeNull()
    expect(privatePage.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    await privatePage.arrayBuffer()
    for (const path of ['/api/me', '/unknown-page']) expect((await fetch(origin + path)).status).toBe(404)
    const ok = await fetch(origin + `/zh/v/${id}`), html = await ok.text()
    expect(ok.status).toBe(200); expect(ok.headers.get('cache-control')).toBe('no-store')
    const nonce = ok.headers.get('content-security-policy-report-only')!.match(/'nonce-([^']+)'/)![1]
    expect(html).toContain(`nonce="${nonce}"`); expect(html).toContain(`https://api.synthetic/media/shares/${id}/video`)
    expect(html).not.toContain('owner@example.test'); expect(html).not.toContain('uploads/owner/original')
    const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/backend-assets\/[^"?#]+)"/g)].map(match => match[1]))]
    expect(assets.length).toBeGreaterThan(1)
    for (const asset of assets) {
      const response = await fetch(origin + asset); expect(response.status).toBe(200)
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
    }
    const head = await fetch(origin + `/v/${id}`, { method: 'HEAD' }); expect(head.status).toBe(200); expect(await head.text()).toBe('')
    await store.revokeShare({ generationId: 'generation', userId: 'owner', now: '2036' })
    expect((await fetch(origin + `/v/${id}`)).status).toBe(404)
    expect(await store.saveShare({ generationId: 'generation', userId: 'owner', shareId: id, posterKey: null, now: '2036' })).toBe(true)
    await h.database.execute("UPDATE generations SET expired_at='2037' WHERE id='generation'")
    expect((await fetch(origin + `/v/${id}`)).status).toBe(410)
    const failed = await fetch(origin + `/v/${failing}`)
    expect(failed.status).toBe(500); expect(errors).toHaveLength(1); expect(errors[0]).toBe(original)
    expect(original).toMatchObject({ code: '42P01' })
    await host.close(); expect((await h.pool!.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
    await expect(fetch(origin + '/')).rejects.toThrow()
  } finally { try { await host?.close() } finally { await h.close() } }
}, 30_000)
