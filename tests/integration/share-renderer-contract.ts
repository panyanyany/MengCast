import { expect, it } from 'vitest'
import { createShareRenderer } from '../../src/server/share-renderer'
import { loadShare, type ShareView } from '../../src/server/shares'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import type { BusinessBackend } from './business-harness'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const SHARE = 'abcdefghijklmnop'
/** 共用真成本准入种子，只对成片状态设fixture；绝不提供空poster/checkImage写能力。 */
async function setup(backend: BusinessBackend) {
  const h = await setupInitialSubmission(backend, false)
  try {
    await h.database.execute("UPDATE generations SET status='succeeded',output_r2_key='outputs/owner/video',completed_at='2035-06-01T00:00:00.000Z' WHERE id='generation'")
    const store = backend === 'd1' ? createD1GenerationAccessStore(h.d1!) : createPostgresGenerationAccessStore(h.pool!)
    expect(await store.saveShare({ generationId: 'generation', userId: 'owner', shareId: SHARE, posterKey: null, now: '2035-06-01T00:00:00.000Z' })).toBe(true)
    return { h, store }
  } catch (error) { await h.close(); throw error }
}
async function snapshot(h: Awaited<ReturnType<typeof setupInitialSubmission>>) {
  return { ...await recoveryStoreSnapshot(h),
    generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
    contact_messages: await h.database.query('SELECT * FROM contact_messages ORDER BY id'),
    generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id'),
    ...(h.d1 ? { generation_start_guard: await h.database.query('SELECT * FROM generation_start_guard ORDER BY ok') } : {}),
  }
}

/** 双库合同验证真实资格与Response边界，render回调不冒充Start已构建产物。 */
export function shareRendererContract(backend: BusinessBackend) {
  it(`${backend} 成本任务真实分享200/停止404/expired与removed410，render前数据与HTTP一致且全表零写`, async () => {
    const { h, store } = await setup(backend)
    try {
      const received: { request: Request; share: ShareView; nonce: string }[] = []
      let cancelled = 0
      const handle = createShareRenderer({ readShare: id => loadShare({ store }, id), async render(request, context) {
        received.push({ request, ...context })
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('explicit renderer boundary')) },
          cancel() { cancelled++ },
        }), { headers: { 'content-type': 'text/html' } })
      } })
      for (const [sql, state, status] of [
        [null, 'ok', 200],
        ["UPDATE generations SET expired_at='2035-06-02' WHERE id='generation'", 'expired', 410],
        ["UPDATE generations SET removed_at='2035-06-02' WHERE id='generation'", 'removed', 410],
      ] as const) {
        if (sql) await h.database.execute(sql)
        const before = await snapshot(h)
        expect(Object.keys(before)).toHaveLength(backend === 'd1' ? 21 : 20)
        const response = await handle(new Request(`https://site.example/zh/v/${SHARE}`))
        expect(response?.status).toBe(status)
        await response?.body?.cancel()
        const beforeHeadCancel = cancelled
        expect(received.at(-1)?.share.state).toBe(state)
        expect(response?.headers.get('content-security-policy-report-only')).toContain(`'nonce-${received.at(-1)?.nonce}'`)
        expect(received.at(-1)?.nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/)
        expect(response?.headers.get('x-robots-tag')).toBe('noindex')
        expect(response?.headers.get('cache-control')).toBe('no-store')
        expect(response?.headers.get('x-frame-options')).toBe('SAMEORIGIN')
        expect(response?.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
        const head = await handle(new Request(`https://site.example/v/${SHARE}`, { method: 'HEAD' }))
        expect(head?.status).toBe(status)
        expect(await head?.text()).toBe('')
        expect(cancelled).toBe(beforeHeadCancel + 1)
        expect(received.at(-1)?.request.method).toBe('HEAD')
        expect(await snapshot(h)).toEqual(before)
        expect(await h.read({ userId: 'owner', orderId: 'none', generationId: 'generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      }
      await store.revokeShare({ generationId: 'generation', userId: 'owner', now: '2035-06-03' })
      expect((await handle(new Request(`https://site.example/v/${SHARE}`)))?.status).toBe(404)
      for (const path of ['/pricing', '/dashboard', '/api/me', '/v/a/b']) expect(await handle(new Request(`https://site.example${path}`))).toBeNull()
      expect((await handle(new Request(`https://site.example/v/${SHARE}`, { method: 'POST' })))?.status).toBe(405)
    } finally { await h.close() }
  })

  it(`${backend} 原驱动查询错误和render错误保对象与堆栈，不伪造missing`, async () => {
    const { h, store } = await setup(backend)
    try {
      let original: unknown
      const reader = { async findShared(id: string) {
        try { return await store.findShared(id) } catch (error) { original = error; throw error }
      } }
      const before = await snapshot(h)
      await h.database.execute('ALTER TABLE generations RENAME TO hidden_generations')
      let renders = 0
      const handle = createShareRenderer({ readShare: id => loadShare({ store: reader }, id), async render() { renders++; return new Response('unexpected') } })
      const failure = await handle(new Request(`https://site.example/v/${SHARE}`)).catch((error: unknown) => error)
      expect(failure).toBe(original)
      expect(failure).toHaveProperty('stack', expect.any(String))
      expect(renders).toBe(0)
      await h.database.execute('ALTER TABLE hidden_generations RENAME TO generations')
      expect(await snapshot(h)).toEqual(before)
      const renderError = new Error('explicit render boundary failure'), stack = renderError.stack
      const broken = createShareRenderer({ readShare: id => loadShare({ store }, id), async render() { throw renderError } })
      await expect(broken(new Request(`https://site.example/v/${SHARE}`))).rejects.toBe(renderError)
      expect(renderError.stack).toBe(stack)
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
}
