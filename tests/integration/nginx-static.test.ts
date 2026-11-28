import { staticArtifactPages } from '../../src/shared/static-artifact-pages'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { writeStaticHeaderManifest } from '../../src/build/static-artifacts'
import { renderNginxStatic, renderNginxStaticMaps } from '../../src/build/nginx-static'

it('真实隔离NGINX有限静态、中文私壳、HEAD/hash头及未知404', async () => {
  const root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/nginx-static-')), client = resolve(root, 'client')
  const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening')
  const address = socket.address(); if (!address || typeof address === 'string') throw new Error('Missing NGINX test port')
  await new Promise<void>(resolve => socket.close(() => resolve()))
  const run = promisify(execFile), config = resolve(root, 'nginx.conf')
  let started = false
  try {
    for (const page of staticArtifactPages()) {
      const file = resolve(client, page.file); await mkdir(dirname(file), { recursive: true })
      await writeFile(file, `<html><script>window.page=${JSON.stringify(page.path)}</script></html>`)
    }
    const entries = await writeStaticHeaderManifest(client, 'https://api.example')
    await writeFile(resolve(root, 'pages.conf'), renderNginxStatic(entries))
    await writeFile(config, `pid ${root}/nginx.pid; error_log ${root}/error.log; events {} http { ${renderNginxStaticMaps()} access_log off; server { listen 127.0.0.1:${address.port}; root ${client}; absolute_redirect off; include ${root}/pages.conf; location / { return 404; } } }`)
    await run('nginx', ['-p', root, '-c', config, '-t'])
    await run('nginx', ['-p', root, '-c', config]); started = true
    const origin = `http://127.0.0.1:${address.port}`
    const page = await fetch(origin + '/zh/pricing')
    expect(page.status).toBe(200); expect(await page.text()).toContain('/zh/pricing')
    expect(page.headers.get('content-security-policy-report-only')).toContain('sha256-')
    for (const path of ['/zh/dashboard/orders/known', '/admin/users/owner', '/zh/checkout/success?order=known']) {
      const shell = await fetch(origin + path)
      expect(shell.status, path).toBe(200); expect(shell.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(shell.headers.get('cache-control')).toBe('private, no-store')
      expect(await shell.text()).toContain(path.startsWith('/admin') ? '/_shells/admin.html' : '/_shells/private-zh.html')
    }
    const sanitized = await fetch(origin + '/zh/checkout/success?order=known&token=private', { redirect: 'manual' })
    expect(sanitized.status).toBe(302)
    expect(sanitized.headers.get('location')).toBe('/zh/checkout/success?order=known')
    expect(sanitized.headers.get('referrer-policy')).toBe('no-referrer')
    const withoutOrder = await fetch(origin + '/checkout/success?token=private', { redirect: 'manual' })
    expect(withoutOrder.headers.get('location')).toBe('/checkout/success')
    const canonical = await fetch(origin + '/zh/dashboard/orders/known/?ref=kept', { redirect: 'manual' })
    expect(canonical.status).toBe(301); expect(canonical.headers.get('location')).toBe('/zh/dashboard/orders/known?ref=kept')
    const head = await fetch(origin + '/pricing', { method: 'HEAD' })
    expect(head.status).toBe(200); expect(await head.text()).toBe('')
    for (const path of ['/missing', '/api/me', '/admin/unknown', '/_shells/admin.html', '/_shells/private-en.html', '/static-security-headers.json']) {
      expect((await fetch(origin + path)).status, path).toBe(404)
    }
    expect((await fetch(origin + '/pricing', { method: 'POST' })).status).toBe(405)
  } finally {
    try { if (started) await run('nginx', ['-p', root, '-c', config, '-s', 'quit']) }
    finally { await rm(root, { recursive: true, force: true }) }
  }
})
