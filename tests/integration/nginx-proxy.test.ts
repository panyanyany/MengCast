import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { createServer as createSocket } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { renderNginxPublicProxy } from '../../src/build/nginx-proxy'

it('真实NGINX公开转发固定Host且剥离身份，保404/410/HEAD并把停机变为503', async () => {
  const root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/nginx-public-')), config = resolve(root, 'nginx.conf')
  const seen: Array<{ url?: string; host?: string; cookie?: string; authorization?: string; ip?: string }> = []
  const backend = createServer((request, response) => {
    seen.push({ url: request.url, host: request.headers.host, cookie: request.headers.cookie, authorization: request.headers.authorization, ip: request.headers['x-real-ip'] as string | undefined })
    response.statusCode = request.url?.includes('expired') ? 410 : 404
    response.setHeader('set-cookie', 'private'); response.setHeader('cache-control', 'no-store'); response.end('actual upstream response')
  })
  backend.listen(0, '127.0.0.1'); await once(backend, 'listening')
  const upstream = backend.address(); if (!upstream || typeof upstream === 'string') throw new Error('Missing upstream port')
  const reservation = createSocket(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening')
  const address = reservation.address(); if (!address || typeof address === 'string') throw new Error('Missing NGINX port')
  await new Promise<void>(done => reservation.close(() => done()))
  const run = promisify(execFile)
  let started = false, backendClosed = false
  try {
    await writeFile(config, `pid ${root}/nginx.pid; error_log ${root}/error.log; events {} http { access_log off; upstream shrimpreel_api { server 127.0.0.1:${upstream.port}; } server { listen 127.0.0.1:${address.port}; ${renderNginxPublicProxy('https://api.example')} location /i { return 418; } location / { return 404; } } }`)
    await run('nginx', ['-p', root, '-c', config, '-t']); await run('nginx', ['-p', root, '-c', config]); started = true
    const origin = `http://127.0.0.1:${address.port}`
    for (const path of ['/zh/v/expired', '/v/missing', '/backend-assets/app.js', '/robots.txt', '/sitemap.xml', '/llms.txt']) {
      const response = await fetch(origin + path, { headers: { Cookie: 'private', Authorization: 'private', 'X-Real-IP': '203.0.113.1' } })
      expect(response.status).toBe(path.includes('expired') ? 410 : 404)
      expect(await response.text()).toBe('actual upstream response'); expect(response.headers.get('set-cookie')).toBeNull()
      expect(seen.at(-1)).toEqual({ url: path, host: 'api.example', cookie: undefined, authorization: undefined, ip: undefined })
    }
    // 邀请只发出固定地址重定向，不向上游发送请求、身份或query。
    const beforeInvites = seen.length
    for (const code of ['a', 'AbC_123-xyz', 'a'.repeat(64)]) {
      for (const method of ['GET', 'HEAD']) {
        const invitation = await fetch(`${origin}/i/${code}?next=https://evil.example&secret=private`, {
          method, redirect: 'manual', headers: { Cookie: 'private', Authorization: 'private' },
        })
        expect(invitation.status).toBe(302)
        expect(invitation.headers.get('location')).toBe(`https://api.example/i/${code}`)
        expect(invitation.headers.get('cache-control')).toBe('no-store')
        expect(invitation.headers.get('x-robots-tag')).toBe('noindex')
        expect(invitation.headers.get('set-cookie')).toBeNull()
      }
    }
    expect((await fetch(origin + '/i/valid', { method: 'POST', redirect: 'manual' })).status).toBe(405)
    for (const path of ['/i', '/i/', '/i/abc/extra', '/i/%41', '/i/abc%2fdef', '/i/abc%5cdef', `/i/${'a'.repeat(65)}`]) {
      expect((await fetch(origin + path, { redirect: 'manual' })).status).toBe(404)
    }
    expect(seen).toHaveLength(beforeInvites)
    const count = seen.length
    for (const path of ['/api/me', '/media/private', '/unknown', '/backend-assets/secret.env']) expect((await fetch(origin + path)).status).toBe(404)
    expect(seen).toHaveLength(count)
    const head = await fetch(origin + '/v/missing', { method: 'HEAD' }); expect(head.status).toBe(404); expect(await head.text()).toBe('')
    expect((await fetch(origin + '/v/missing', { method: 'POST' })).status).toBe(405)
    backend.closeAllConnections(); await new Promise<void>(done => backend.close(() => done())); backendClosed = true
    const unavailable = await fetch(origin + '/v/missing')
    expect(unavailable.status).toBe(503); expect(unavailable.headers.get('cache-control')).toBe('no-store')
  } finally {
    try { if (started) await run('nginx', ['-p', root, '-c', config, '-s', 'quit']) }
    finally {
      if (!backendClosed) { backend.closeAllConnections(); await new Promise<void>(done => backend.close(() => done())) }
      await rm(root, { recursive: true, force: true })
    }
  }
})
