import { expect, it } from 'vitest'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'

// 真实D1缺少必要结构时不能固定成功；恢复结构后无需重启Worker。
it('默认Workers真实D1故障503并恢复，GET/HEAD不读取会话且不回显SQL', async () => {
  const f = await setupTakedownRuntimeFixture()
  try {
    await f.env.DB.prepare('ALTER TABLE users RENAME TO health_unavailable_users').run()
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(new URL('/api/health', f.url), { method, headers: { cookie: 'sid=unknown' } })
      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      if (method === 'GET') {
        const body = await response.json()
        expect(body).toMatchObject({ ok: false, live: true, dependencies: { database: 'unavailable' } })
        expect(JSON.stringify(body)).not.toContain('health_unavailable_users')
        expect(JSON.stringify(body)).not.toContain('SELECT')
      } else expect(await response.text()).toBe('')
    }
    await f.env.DB.prepare('ALTER TABLE health_unavailable_users RENAME TO users').run()
    await f.env.DB.prepare('DROP TABLE sessions').run()
    const healthy = await fetch(new URL('/api/health', f.url), { headers: { cookie: 'sid=unknown' } })
    expect(healthy.status).toBe(200)
    expect(await healthy.json()).toMatchObject({ ok: true, live: true, dependencies: { database: 'ready' } })
  } finally { await f.close() }
})
