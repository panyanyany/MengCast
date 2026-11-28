import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createTestHarness } from 'wrangler'
import { expect, it } from 'vitest'

it('真实静态前端读取构建资产并有限转发到真实独立Workers后端', async () => {
  const root = resolve('dist/workers/server'), base = mkdtempSync(resolve('.tmp/static-frontend-vps-api/paired-workers-'))
  cpSync(root, resolve(base, 'built'), { recursive: true })
  const backendConfig = JSON.parse(readFileSync(resolve(root, 'wrangler.json'), 'utf8'))
  backendConfig.main = resolve(base, 'built/index.js'); backendConfig.assets.directory = resolve(root, backendConfig.assets.directory)
  for (const database of backendConfig.d1_databases) database.migrations_dir = resolve(root, database.migrations_dir)
  writeFileSync(resolve(base, 'backend.json'), JSON.stringify(backendConfig))
  const keys = readFileSync('.env.example', 'utf8').split('\n').flatMap(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1] ?? [])
  const backend = createTestHarness({ workers: [{ configPath: resolve(base, 'backend.json'), secrets: {
    ...Object.fromEntries(keys.map(key => [key, ''])), SESSION_SECRET: 'isolated-paired-workers-session-secret',
  } }] })
  let frontend: ReturnType<typeof createTestHarness> | undefined
  try {
    const { url: backendUrl } = await backend.listen()
    await backend.getWorker<Env>().applyD1Migrations('DB')
    // 测试只覆盖真实产物传输；客户端构建origin的水合另由配对浏览器验收。
    writeFileSync(resolve(base, 'frontend.json'), JSON.stringify({ name: 'isolated-static-frontend',
      main: resolve('src/frontend-worker.ts'), compatibility_date: '2026-06-19', compatibility_flags: ['nodejs_compat'],
      assets: { directory: resolve('dist/frontend/client'), binding: 'ASSETS', run_worker_first: true },
      vars: { SITE_URL: 'https://website.synthetic', API_URL: backendUrl, APP_ENV: 'production' },
    }))
    frontend = createTestHarness({ workers: [{ configPath: resolve(base, 'frontend.json') }] })
    const { url } = await frontend.listen()
    // 邀请只能跳固定API，Cookie仍由真实后端签发，不在网站中转身份。
    const invite = await fetch(new URL('/i/ABCDEFGH?next=https://untrusted.invalid', url), { redirect: 'manual' })
    expect(invite.status).toBe(302)
    expect(invite.headers.get('location')).toBe(new URL('/i/ABCDEFGH', backendUrl).href)
    expect(invite.headers.get('set-cookie')).toBeNull()
    expect(invite.headers.get('cache-control')).toBe('no-store')
    expect(invite.headers.get('x-robots-tag')).toBe('noindex')
    const page = await fetch(new URL('/zh/pricing', url))
    expect(page.status).toBe(200); expect(page.headers.get('content-security-policy-report-only')).toContain('sha256-')
    expect(await page.text()).toContain('lang="zh-CN"')
    const share = await fetch(new URL('/zh/v/abcdefghijklmnop', url)), html = await share.text()
    expect(share.status).toBe(404); expect(share.headers.get('cache-control')).toBe('no-store')
    expect(share.headers.get('content-security-policy-report-only')).toContain('nonce-')
    expect(share.headers.get('set-cookie')).toBeNull()
    const asset = html.match(/(?:src|href)="(\/backend-assets\/[^"?#]+)"/)?.[1]
    expect(asset).toBeTruthy()
    expect((await fetch(new URL(asset!, url))).status).toBe(200)
    expect((await fetch(new URL('/robots.txt', url))).status).toBe(200)
    for (const path of ['/api/me', '/media/private', '/unknown', '/backend-assets/secrets.env']) {
      expect((await fetch(new URL(path, url))).status, path).toBe(404)
    }
    const shell = await fetch(new URL('/zh/dashboard/orders/order-1', url))
    expect(shell.status).toBe(200); expect(shell.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect((await fetch(new URL('/v/abcdefghijklmnop', url), { method: 'HEAD' })).status).toBe(404)
    expect((await fetch(new URL('/v/abcdefghijklmnop', url), { method: 'POST' })).status).toBe(405)
  } finally { try { await frontend?.close() } finally { await backend.close() } }
}, 90_000)
