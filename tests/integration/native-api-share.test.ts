import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { openNativeApiHost } from '../../src/runtime/native-api-host'
import { createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { setupInitialSubmission } from './submission-initial-contract'
import { resourcesFixture } from './native-resources-fixture'
import { backupConnection } from './postgres-restore-harness'

// 只使用新鲜编译Start服务端及配套client，不能用手写HTML替代真实SSR。
beforeAll(async () => {
  await promisify(execFile)('pnpm', ['exec', 'vite', 'build', '--config', 'vite.share.config.ts'], {
    env: { ...process.env, DEPLOY_TARGET: 'vps', SITE_URL: 'https://website.synthetic', API_URL: 'https://api.synthetic' },
    timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
  })
}, 130_000)
it('实际Native API分享SSR、有限assets、撤销与到期；PG原错500不吞异常且完整关闭', async () => {
  const h = await setupInitialSubmission('postgres', false), resources = await resourcesFixture(), errors: unknown[] = []
  let host: Awaited<ReturnType<typeof openNativeApiHost>> | undefined
  try {
    const database = new URL(resources.configuration.databaseUrl)
    database.searchParams.set('options', `-c search_path=${h.schema!}`)
    const store = createPostgresGenerationAccessStore(h.pool!), id = 'abcdefghijklmnop'
    await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/video',completed_at='2035' WHERE id='generation'")
    expect(await store.saveShare({ generationId: 'generation', userId: 'owner', shareId: id, posterKey: null, now: '2035' })).toBe(true)
    const input = { dump: { connection: backupConnection(), schema: h.schema! }, dynamicDirectory: resolve('dist/dynamic-share'),
      onHttpError(error: unknown) { errors.push(error) } }
    host = await openNativeApiHost({ ...resources.configuration, databaseUrl: database.toString(), listen: { host: '127.0.0.1', port: 0 } }, input)
    const origin = `http://127.0.0.1:${host.port}`, response = await fetch(origin + `/zh/v/${id}`), html = await response.text()
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-robots-tag')).toBe('noindex')
    const nonce = response.headers.get('content-security-policy-report-only')!.match(/'nonce-([^']+)'/)![1]
    expect(html).toContain(`nonce="${nonce}"`); expect(html).toContain(`https://api.synthetic/media/shares/${id}/video`)
    expect(html).not.toContain('owner@example.test'); expect(html).not.toContain('uploads/owner/original')
    const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/backend-assets\/[^"?#]+)"/g)].map(match => match[1]))]
    expect(assets.length).toBeGreaterThan(1)
    for (const path of assets) {
      const asset = await fetch(origin + path); expect(asset.status).toBe(200)
      expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(0)
    }
    const head = await fetch(origin + `/v/${id}`, { method: 'HEAD' })
    expect(head.status).toBe(200); expect(await head.text()).toBe('')
    for (const path of ['/', '/dashboard', '/backend-assets/%2e%2e/secret', '/v/not-an-id'])
      expect((await fetch(origin + path)).status).toBe(404)
    expect((await fetch(origin + '/api/health')).status).toBe(200)
    await store.revokeShare({ generationId: 'generation', userId: 'owner', now: '2036' })
    expect((await fetch(origin + `/v/${id}`)).status).toBe(404)
    expect(await store.saveShare({ generationId: 'generation', userId: 'owner', shareId: id, posterKey: null, now: '2036' })).toBe(true)
    await h.database.execute("UPDATE generations SET expired_at='2037' WHERE id='generation'")
    expect((await fetch(origin + `/v/${id}`)).status).toBe(410)
    await h.database.execute('ALTER TABLE generations RENAME TO hidden_share_generations')
    const failure = await fetch(origin + `/v/${id}`)
    expect(failure.status).toBe(500); expect(errors).toHaveLength(1); expect(errors[0]).toBeInstanceOf(Error)
    expect(errors[0]).toMatchObject({ code: '42P01' }); expect(String(errors[0])).not.toContain(resources.configuration.databaseUrl)
    await host.close(); expect(await resources.pids()).toEqual([])
    await expect(fetch(origin + '/api/health')).rejects.toThrow()
  } finally { try { await host?.close() } finally { try { await resources.close() } finally { await h.close() } } }
}, 30_000)
