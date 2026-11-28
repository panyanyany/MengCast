import { expect, it } from 'vitest'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { recoverySeedSnapshot } from './takedown-recovery-seed'

/** fresh build 默认 Workers：只固定实际回调路径免 Origin，未知相似前缀拒绝且零业务写入。 */
it('默认Workers主应用保留health与真实webhook协议，未知回调前缀不绕过CSRF', async () => {
  const f = await setupTakedownRuntimeFixture()
  try {
    await f.seedExpiredSession()
    const before = await recoverySeedSnapshot(f.env)
    expect((await fetch(new URL('/api/health', f.url))).status).toBe(200)
    for (const path of ['/api/webhooks/not-registered', '/api/webhooks/fal/ordinary', '/api/webhooks/stripe-extra']) {
      const response = await fetch(new URL(path, f.url), { method: 'POST', body: '{}' })
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: 'bad_origin' })
    }
    for (const provider of ['waffo', 'dodo', 'stripe', 'fal', 'yir', 'nanoapi']) {
      const response = await fetch(new URL(`/api/webhooks/${provider}`, f.url), { method: 'POST', body: '{}' })
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: 'invalid_webhook' })
    }
    const ordinary = await fetch(new URL('/api/contact', f.url), { method: 'POST', body: '{}', headers: { origin: 'https://evil.example' } })
    expect(ordinary.status).toBe(403)
    expect(await ordinary.json()).toMatchObject({ error: 'bad_origin' })
    expect(await recoverySeedSnapshot(f.env)).toEqual(before)
  } finally { await f.close() }
})
