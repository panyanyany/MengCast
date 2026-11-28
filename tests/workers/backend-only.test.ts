import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createTestHarness } from 'wrangler'
import { expect, it } from 'vitest'

it('独立Workers真实产物拒绝普通页面，保API、动态分享、nonce与配套资产', async () => {
  const root = resolve('dist/workers/server'), base = mkdtempSync(resolve('.tmp/static-frontend-vps-api/workers-backend-'))
  cpSync(root, resolve(base, 'built'), { recursive: true })
  const config = JSON.parse(readFileSync(resolve(root, 'wrangler.json'), 'utf8'))
  // 来源合同取实际构建输入，不能要求每位构建者使用同一个测试域名。
  const website = new URL(config.vars.SITE_URL).origin
  config.main = resolve(base, 'built/index.js'); config.assets.directory = resolve(root, config.assets.directory)
  for (const database of config.d1_databases) database.migrations_dir = resolve(root, database.migrations_dir)
  writeFileSync(resolve(base, 'wrangler.json'), JSON.stringify(config))
  const keys = readFileSync('.env.example', 'utf8').split('\n').flatMap(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1] ?? [])
  const harness = createTestHarness({ workers: [{ configPath: resolve(base, 'wrangler.json'),
    secrets: { ...Object.fromEntries(keys.map(key => [key, ''])), SESSION_SECRET: 'isolated-workers-backend-session-secret' } }] })
  try {
    const { url } = await harness.listen(), worker = harness.getWorker<Env>()
    await worker.applyD1Migrations('DB')
    for (const path of ['/', '/pricing', '/zh/pricing', '/dashboard', '/admin/users/owner', '/definitely-missing']) {
      const response = await fetch(new URL(path, url))
      expect(response.status, path).toBe(404)
    }
    const invite = await fetch(new URL('/i/ABCDEFGH?next=https://untrusted.invalid', url), { redirect: 'manual' })
    expect(invite.status).toBe(302)
    expect(invite.headers.get('location')).toBe(`${website}/?ref=invite`)
    expect(invite.headers.get('set-cookie')).toContain('vt_ref=ABCDEFGH')
    expect(invite.headers.get('set-cookie')).toContain('HttpOnly')
    expect(invite.headers.get('cache-control')).toBe('no-store')
    expect(invite.headers.get('x-robots-tag')).toBe('noindex')
    const health = await fetch(new URL('/api/health', url), { headers: { Origin: website } })
    expect(health.status).toBe(200); expect(await health.json()).toMatchObject({ ok: true })
    expect(health.headers.get('access-control-allow-origin')).toBe(website)
    const denied = await fetch(new URL('/api/health', url), { headers: { Origin: 'https://untrusted.invalid' } })
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
    const response = await fetch(new URL('/zh/v/abcdefghijklmnop', url)), html = await response.text()
    expect(response.status).toBe(404); expect(response.headers.get('x-robots-tag')).toBe('noindex')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const nonce = response.headers.get('content-security-policy-report-only')!.match(/'nonce-([^']+)'/)![1]
    expect(html).toContain(`nonce="${nonce}"`)
    const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/backend-assets\/[^"?#]+)"/g)].map(match => match[1]))]
    expect(assets.length).toBeGreaterThan(1)
    for (const asset of assets) {
      const result = await fetch(new URL(asset, url)); expect(result.status, asset).toBe(200)
      expect((await result.arrayBuffer()).byteLength).toBeGreaterThan(0)
    }
    const head = await fetch(new URL('/v/abcdefghijklmnop', url), { method: 'HEAD' })
    expect(head.status).toBe(404); expect(await head.text()).toBe('')
    expect((await fetch(new URL('/v/abcdefghijklmnop', url), { method: 'POST' })).status).toBe(405)
  } finally { await harness.close() }
}, 60_000)
