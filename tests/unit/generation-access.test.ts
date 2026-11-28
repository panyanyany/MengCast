import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('生成查询与分享 HTTP 权限', () => {
  let sqlite: DatabaseSync
  let env: Env
  let owner: string
  let stranger: string
  const get = vi.fn()
  const remove = vi.fn()
  // 经真实会话和公共中间件访问，只替换对象存储系统边界。
  const request = (path: string, cookie = owner, method = 'GET') => app.request(`${ORIGIN}${path}`, {
    method, headers: { cookie, origin: ORIGIN, 'content-length': '0' },
  }, env)
  beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:'); migrate(sqlite)
    get.mockReset(); remove.mockReset()
    get.mockImplementation(async () => ({ body: 'video', size: 5, httpEtag: '"video"', writeHttpMetadata() {} }))
    env = { DB: d1Shim(sqlite), KV: kvShim(), MEDIA: { get, delete: remove },
      APP_ENV: 'development', SITE_URL: ORIGIN, ADMIN_EMAILS: '',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
    // 使用登录入口创建两个独立身份，避免用替换权限函数掩盖访问控制回归。
    const login = async (email: string) => {
      const response = await app.request(`${ORIGIN}/api/auth/dev-login`, { method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email }) }, env)
      return response.headers.get('set-cookie')!.split(';')[0]!
    }
    owner = await login('owner@example.com'); stranger = await login('stranger@example.com')
    const user = sqlite.prepare('SELECT id FROM users WHERE email = ?').get('owner@example.com') as { id: string }
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds,
      credits_cost, upload_id, status, provider, output_r2_key, created_at, updated_at)
      VALUES ('gen', ?, 'default', 'short', 5, 6, 'upl', 'succeeded', 'mock', 'outputs/video', ?, ?)`)
      .run(user.id, now, now)
  })
  afterEach(() => sqlite.close())

  it('他人无法读取、分享或删除，原记录与存储均保留', async () => {
    for (const [path, method] of [['', 'GET'], ['/video', 'GET'], ['/share', 'POST'], ['/share', 'DELETE'], ['', 'DELETE']]) {
      const response = await request(`/api/generations/gen${path}`, stranger, method)
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'not_found' })
    }
    expect(sqlite.prepare('SELECT id, share_id FROM generations').get()).toEqual({ id: 'gen', share_id: null })
    expect(get).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled()
  })

  it('本人能查询和读取视频；列表不向他人显示', async () => {
    expect(await (await request('/api/generations/gen')).json()).toMatchObject({ generation: { id: 'gen' } })
    const video = await request('/api/generations/gen/video')
    expect(video.status).toBe(200); expect(await video.text()).toBe('video')
    expect(await (await request('/api/generations', stranger)).json()).toEqual({ generations: [] })
  })

  it('撤销分享后旧分享数据标为缺失，公开视频和封面返回404', async () => {
    const shared = await request('/api/generations/gen/share', owner, 'POST')
    expect(shared.status).toBe(200)
    const { shareId } = await shared.json() as { shareId: string }
    expect(await (await request(`/api/shares/${shareId}`, '')).json()).toMatchObject({ share: { state: 'ok', id: shareId } })
    expect((await request(`/media/shares/${shareId}/video`, '')).status).toBe(200)
    expect((await request('/api/generations/gen/share', owner, 'DELETE')).status).toBe(200)
    const data = await request(`/api/shares/${shareId}`, '')
    expect(data.headers.get('cache-control')).toBe('no-store')
    expect(await data.json()).toEqual({ share: { state: 'missing' } })
    for (const file of ['video', 'poster.jpg']) expect((await request(`/media/shares/${shareId}/${file}`, '')).status).toBe(404)
    expect(sqlite.prepare('SELECT share_id FROM generations').get()).toEqual({ share_id: null })
  })
})
