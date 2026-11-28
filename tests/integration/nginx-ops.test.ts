import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { openNativeApiHost } from '../../src/runtime/native-api-host'
import { generateNginx } from '../../scripts/nginx-generate'
import { NGINX_BUILD_METADATA } from '../../src/build/nginx-proxy'
import { taskHostFixture } from './native-task-host-fixture'

/** 两个实际监听分别模拟主站和API域，不借浏览器路由或手写API替身。 */
async function port() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing NGINX ops port')
  await new Promise<void>(done => server.close(() => done()))
  return address.port
}
it('通用NGINX配置接真实NativeAPI，后端停机仍提供静态且API/分享503', async () => {
  const f = await taskHostFixture(), root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/nginx-ops-'))
  const site = resolve(root, 'site'), config = resolve(root, 'nginx.conf'), run = promisify(execFile), errors: unknown[] = []
  let host: Awaited<ReturnType<typeof openNativeApiHost>> | undefined, started = false
  try {
    const { siteUrl, apiUrl } = JSON.parse(await readFile(resolve('dist/frontend', NGINX_BUILD_METADATA), 'utf8'))
    host = await openNativeApiHost({ ...f.configuration, listen: { host: '127.0.0.1', port: 0 },
      public: { ...f.configuration.public, siteUrl, apiUrl }, trustedOrigins: [siteUrl],
    }, {
      dump: f.input.dump, dynamicDirectory: resolve('dist/dynamic-share'), trustedProxyAddresses: ['127.0.0.1'], onHttpError: error => errors.push(error),
    })
    const nginxPort = await port()
    await mkdir(site); await cp('dist/frontend', resolve(site, 'dist/frontend'), { recursive: true })
    await writeFile(resolve(site, 'api.json'), JSON.stringify({ runtime: { listen: { host: '127.0.0.1', port: host.port } } }))
    const args = ['--api-host', 'api.json', '--output', 'site.conf']
    const generated = await generateNginx(args, site, { SITE_URL: siteUrl, API_URL: apiUrl })
    const original = await readFile(generated, 'utf8')
    await expect(generateNginx(args, site, { SITE_URL: 'https://other-build.example.test', API_URL: apiUrl }))
      .rejects.toThrow('SITE_URL 与构建产物不一致')
    expect(await readFile(generated, 'utf8')).toBe(original)
    const snippet = original.replaceAll('listen 80;', `listen 127.0.0.1:${nginxPort};`)
    await writeFile(config, `pid ${root}/nginx.pid; error_log ${root}/error.log; events {} http { access_log off; include /etc/nginx/mime.types; ${snippet} }`)
    await run('nginx', ['-p', root, '-c', config, '-t']); await run('nginx', ['-p', root, '-c', config]); started = true
    const nginx = `http://127.0.0.1:${nginxPort}`
    // Node fetch 会重写 Host，使用原生 HTTP 客户端验证同一监听端口的虚拟主机选择。
    const request = (url: string, path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
      new Promise<Response>((done, reject) => {
        const outgoing = httpRequest(nginx + path, {
          method: init?.method, headers: { ...init?.headers, Host: new URL(url).host },
        }, response => {
          response.setEncoding('utf8')
          let body = ''
          response.on('data', chunk => { body += chunk })
          response.once('error', reject)
          response.once('end', () => done(new Response(body, {
            status: response.statusCode, headers: response.rawHeaders
              .flatMap((value, index, headers) => index % 2 === 0 ? [[value, headers[index + 1]!]] : []),
          })))
        })
        outgoing.once('error', reject)
        outgoing.end(init?.body)
      })
    const website = (path: string) => request(siteUrl, path)
    const api = (path: string, init?: Parameters<typeof request>[2]) => request(apiUrl, path, init)
    const page = await website('/zh/pricing')
    expect(page.status).toBe(200); expect(page.headers.get('content-security-policy-report-only')).toContain('sha256-')
    const html = await page.text()
    expect(html).toContain('lang="zh-CN"')
    const asset = html.match(/(?:src|href)="(\/assets\/[^"?#]+\.js)"/)?.[1]
    expect(asset).toBeTruthy()
    const script = await website(asset!)
    expect(script.status).toBe(200); expect(script.headers.get('content-type')).toContain('javascript')
    const health = await api('/api/health', { headers: { Origin: siteUrl } })
    expect(health.status).toBe(200); expect(await health.json()).toMatchObject({ ok: true })
    expect(health.headers.get('access-control-allow-origin')).toBe(siteUrl)
    const share = await website('/zh/v/abcdefghijklmnop')
    expect(share.status).toBe(404); expect(share.headers.get('content-security-policy-report-only')).toContain('nonce-')
    expect(await share.text()).toContain('<html')
    for (const path of ['/api/dev/config', '/api/auth/dev-login', '/api/mock-payments/order/confirm', '/__scheduled']) {
      expect((await api(path)).status, path).toBe(404)
    }
    const devInput = { method: 'POST', headers: { Origin: siteUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'nginx-control@example.test' }) }
    expect((await fetch(`http://127.0.0.1:${host.port}/api/auth/dev-login`, devInput)).status).toBe(200)
    expect((await api('/api/auth/dev-login', devInput)).status).toBe(404)
    for (const path of ['/api/me', '/src/server.ts', '/static-security-headers.json', '/nginx-static.conf', '/unknown']) {
      expect((await website(path)).status, path).toBe(404)
    }
    await host.close()
    expect((await website('/zh/pricing')).status).toBe(200)
    expect((await website('/v/abcdefghijklmnop')).status).toBe(503)
    expect((await api('/api/health')).status).toBe(503)
    expect(errors).toEqual([])
  } finally {
    try { if (started) await run('nginx', ['-p', root, '-c', config, '-s', 'quit']) }
    finally { try { await host?.close(); await f.close() } finally { await rm(root, { recursive: true, force: true }) } }
  }
}, 30_000)
