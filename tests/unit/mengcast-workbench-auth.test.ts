import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { mountWorkbenchAuth } from '../../scripts/mengcast-workbench-auth.ts'

const publicOrigin = 'https://studio.example'
const address = '127.0.0.1:4178'
const passwordHash = 'scrypt:04040404040404040404040404040404:25a4d206a8b60b22f7eb3a6a4be9076c78b1fa40e71185285b367256ea80a068'

function studio(options: Partial<Parameters<typeof mountWorkbenchAuth>[1]> = {}) {
  const app = new Hono()
  mountWorkbenchAuth(app, {
    address, origin: publicOrigin, passwordHash,
    renderLogin: (language, failure) => `login ${language} ${failure ?? ''}`,
    ...options,
  })
  app.get('/', c => c.text('工作台'))
  app.get('/ui/demo/example.mp4', c => c.text('示例'))
  app.get('/api/settings', c => c.json({ videoConfigured: true }))
  app.get('/api/media/example.mp4', c => c.text('私人媒体'))
  app.post('/api/episode/collect', c => c.json({ accepted: true }))
  app.post('/api/episode/generate', c => c.json({ accepted: true }))
  return app
}

function post(origin: string, body?: URLSearchParams, cookie?: string): RequestInit {
  return {
    method: 'POST', body,
    headers: { host: new URL(origin).host, origin, ...(cookie ? { cookie } : {}) },
  }
}

function credentials(password = 'valid test password') {
  return new URLSearchParams({ username: 'admin', password, lang: 'en' })
}

describe('统一工作台登录', () => {
  it('未登录只可打开登录页或不含配置的健康检查', async () => {
    const app = studio()
    const headers = { host: 'studio.example' }
    const home = await app.request(publicOrigin + '/?lang=en', { headers })
    expect(home.status).toBe(303)
    expect(home.headers.get('location')).toBe('/login?lang=en')
    const login = await app.request(publicOrigin + '/login?lang=en', { headers })
    expect(await login.text()).toContain('login en')
    const health = await app.request(publicOrigin + '/health.json', { headers })
    expect(await health.json()).toEqual({ ok: true })

    for (const path of ['/ui/demo/example.mp4', '/api/settings', '/api/media/example.mp4']) {
      expect((await app.request(publicOrigin + path, { headers })).status).toBe(401)
    }
    for (const path of ['/api/episode/collect', '/api/episode/generate']) {
      expect((await app.request(publicOrigin + path, post(publicOrigin))).status).toBe(401)
    }
  })

  it('登录后读取同一工作台，退出撤销已签发的会话', async () => {
    const app = studio()
    const response = await app.request(publicOrigin + '/login', post(publicOrigin, credentials()))
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/?lang=en')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const setCookie = response.headers.get('set-cookie')!
    expect(setCookie).toMatch(/; HttpOnly/i)
    expect(setCookie).toMatch(/; SameSite=Strict/i)
    expect(setCookie).toMatch(/; Secure/i)
    expect(setCookie).not.toContain('valid test password')
    const cookie = setCookie.split(';')[0]
    const headers = { host: 'studio.example', cookie }
    expect(await (await app.request(publicOrigin + '/', { headers })).text()).toBe('工作台')
    expect(await (await app.request(publicOrigin + '/ui/demo/example.mp4', { headers })).text()).toBe('示例')
    expect(await (await app.request(publicOrigin + '/api/settings', { headers })).json()).toEqual({ videoConfigured: true })
    expect((await app.request(publicOrigin + '/logout', post(publicOrigin, new URLSearchParams({ lang: 'en' }), cookie))).headers.get('location')).toBe('/login?lang=en')
    expect((await app.request(publicOrigin + '/api/settings', { headers })).status).toBe(401)
  })

  it('回环与 HTTPS 分别登录，过期会话无法继续查看媒体', async () => {
    const localOrigin = 'http://' + address
    let now = 100
    const app = studio({ now: () => now })
    const response = await app.request(localOrigin + '/login', post(localOrigin, credentials()))
    const setCookie = response.headers.get('set-cookie')!
    expect(setCookie).not.toMatch(/; Secure/i)
    const cookie = setCookie.split(';')[0]
    const localHeaders = { host: address, cookie }
    const file = '/api/media/example.mp4'
    expect((await app.request(localOrigin + file, { headers: localHeaders })).status).toBe(200)
    expect((await app.request(publicOrigin + file, { headers: { host: 'studio.example', cookie } })).status).toBe(401)
    now += 8 * 60 * 60 * 1000
    expect((await app.request(localOrigin + file, { headers: localHeaders })).status).toBe(401)
  })

  it('拒绝错误主机及跨站登录，不接受转发标头覆盖', async () => {
    const app = studio()
    const request = post(publicOrigin, credentials())
    const wrongOrigin = await app.request(publicOrigin + '/login', { ...request, headers: {
      ...request.headers, origin: 'https://other.example', 'x-forwarded-host': 'studio.example',
    } })
    expect(wrongOrigin.status).toBe(403)
    expect(wrongOrigin.headers.get('set-cookie')).toBeNull()
    expect((await app.request(publicOrigin + '/', { headers: {
      host: 'other.example', 'x-forwarded-host': 'studio.example',
    } })).status).toBe(403)
  })

  it('连续错误受到限速，窗口结束后可正常登录，缺少凭据时保持锁定', async () => {
    let now = 100
    const app = studio({ now: () => now })
    for (let attempt = 0; attempt < 8; attempt++) {
      const response = await app.request(publicOrigin + '/login', post(publicOrigin, credentials('wrong')))
      expect(response.status).toBe(401)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    const limited = await app.request(publicOrigin + '/login', post(publicOrigin, credentials()))
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    now += 60_000
    expect((await app.request(publicOrigin + '/login', post(publicOrigin, credentials()))).status).toBe(303)
    const locked = studio({ passwordHash: undefined })
    const missing = await locked.request(publicOrigin + '/login', post(publicOrigin, credentials()))
    expect(missing.status).toBe(503)
    expect(missing.headers.get('set-cookie')).toBeNull()
  })

  it('公网限速按可信反代的地址区分，不会锁住另一客户端', async () => {
    const app = studio()
    function login(address: string, password: string) {
      const request = post(publicOrigin, credentials(password))
      return app.request(publicOrigin + '/login', { ...request, headers: {
        ...request.headers, 'x-real-ip': address, 'x-forwarded-for': '198.51.100.10',
      } })
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      expect((await login('192.0.2.11', 'wrong')).status).toBe(401)
    }
    expect((await login('192.0.2.11', 'valid test password')).status).toBe(429)
    expect((await login('2001:db8::12', 'valid test password')).status).toBe(303)
  })

  it('回环请求无法伪造反代地址来避开限速', async () => {
    const app = studio()
    const localOrigin = 'http://' + address
    for (let attempt = 0; attempt <= 8; attempt++) {
      const request = post(localOrigin, credentials(attempt === 8 ? 'valid test password' : 'wrong'))
      const response = await app.request(localOrigin + '/login', { ...request, headers: {
        ...request.headers, 'x-real-ip': `192.0.2.${10 + attempt}`,
      } })
      expect(response.status).toBe(attempt === 8 ? 429 : 401)
    }
  })

  it('会话过期或缺失时提交同源退出表单仍清理 Cookie 并跳回登录页', async () => {
    const app = studio()
    const response = await app.request(publicOrigin + '/logout', post(publicOrigin, new URLSearchParams({ lang: 'en' })))
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/login?lang=en')
    expect(response.headers.get('set-cookie')).toMatch(/Max-Age=0/i)
    // 跨站伪造退出仍被 403 拒绝。
    const forged = await app.request(publicOrigin + '/logout', {
      method: 'POST',
      headers: { host: 'studio.example', origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'lang=zh',
    })
    expect(forged.status).toBe(403)
  })
})
