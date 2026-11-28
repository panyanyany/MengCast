import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { backupKey } from '../../src/server/backup'
import { recoverySeedSnapshot } from './takedown-recovery-seed'
import { setupFalRuntime } from './fal-runtime-fixture'

const bytes = Uint8Array.from([0, 255, 1, 2, 128, 10, 13, 42])
const outputKey = 'outputs/owner/generation.mp4'
const timestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)

/** 真R2及真实完整持久状态；允许成功时只有明确业务列变化。 */
async function snapshot(env: Env): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoverySeedSnapshot(env), generation_submissions:
    (await env.DB.prepare('SELECT * FROM generation_submissions ORDER BY generation_id,stage').all<Record<string, unknown>>()).results }
}
for (const length of ['known', 'chunked'] as const) it(`built queue真实Fal ${length}输出下载到R2且重投保赢家`, async () => {
  const cost = Math.round(site.durations[0].seconds * site.video.sourceFps / 16 * site.video.costCentsPerVideoSecond)
  const served: Array<{ method: string | undefined; path: string | undefined }> = []
  const server = createServer((request, response) => {
    served.push({ method: request.method, path: request.url })
    if (request.method !== 'GET' || request.url !== '/output.mp4') { response.statusCode = 404; response.end(); return }
    response.setHeader('content-type', 'video/mp4')
    if (length === 'known') response.setHeader('content-length', bytes.byteLength)
    else { response.setHeader('transfer-encoding', 'chunked'); response.flushHeaders() }
    response.write(bytes.slice(0, 3))
    response.end(bytes.slice(3))
  })
  let f: Awaited<ReturnType<typeof setupFalRuntime>> | undefined
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected isolated output HTTP address')
    const outputUrl = `http://127.0.0.1:${address.port}/output.mp4`
    // 唯一测试输出地址之外只允许该harness origin和精确synthetic Fal端点。
    f = await setupFalRuntime(false, { url: outputUrl })
    const backup = backupKey(new Date().toISOString().slice(0, 10))
    await f.env.MEDIA.put('outputs/unrelated/keep.mp4', 'isolated-unrelated-output')
    await f.send('submit')
    const before = await snapshot(f.env)
    expect(Object.keys(before)).toHaveLength(18)
    expect(before.generations).toEqual([expect.objectContaining({ status: 'processing', attempts: 1,
      provider: 'fal', provider_request_id: 'runtime-paid', output_r2_key: null, provider_cost_cents: null })])
    const acceptedPlan = await f.plan()
    expect(acceptedPlan).toMatchObject({ phase: 'accepted', request_id: 'runtime-paid' })
    expect(f.posts).toHaveLength(1)
    const seen = f.completedIds('poll')
    await f.send('poll')
    expect(f.completedIds('poll').some(id => !seen.includes(id))).toBe(true)
    const after = await snapshot(f.env)
    // 通知真实未配置仍会创建一条skipped发件箱，逐字独立验证下方邮件。
    expect(after).toEqual({ ...before, generations: before.generations.map(row => ({ ...row,
      status: 'succeeded', output_r2_key: outputKey, provider_cost_cents: cost,
      completed_at: timestamp, updated_at: timestamp })), email_outbox: [{
        id: expect.stringMatching(/^eml_/), dedupe_key: 'generation_succeeded:generation',
        template: 'generation_succeeded', to_email: 'owner@example.test', user_id: 'owner', locale: 'en',
        params: expect.any(String), subject: null, status: 'skipped', attempts: 0,
        next_attempt_at: timestamp, provider_message_id: null, last_error: 'email_not_configured',
        created_at: timestamp, sent_at: null, delivery_claim: null,
      }] })
    expect(after.email_outbox).toHaveLength(1)
    expect(JSON.parse(String(after.email_outbox[0]!.params))).toEqual({ generationId: 'generation',
      expiresAt: site.retention.outputDays > 0 ? timestamp : null })
    expect(after.generations[0]!.updated_at).toBe(after.generations[0]!.completed_at)
    expect(await f.plan()).toEqual(acceptedPlan)
    const object = await f.env.MEDIA.get(outputKey)
    expect(object).not.toBeNull()
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(bytes)
    expect(object!.httpMetadata?.contentType).toBe('video/mp4')
    expect(served.length).toBeGreaterThan(0)
    expect(served.every(request => request.method === 'GET' && request.path === '/output.mp4')).toBe(true)
    expect(f.outputReads.length).toBe(served.length)
    for (const read of f.outputReads) expect(read).toEqual({ url: outputUrl,
      length: length === 'known' ? String(bytes.byteLength) : null, transfer: length === 'chunked' ? 'chunked' : null })
    expect(after.users).toEqual([expect.objectContaining({ id: 'owner', credits: 17 })])
    expect(after.credit_grants).toEqual([expect.objectContaining({ amount: 20, remaining: 17 })])
    expect(after.credit_ledger.map(row => ({ delta: row.delta, reason: row.reason, key: row.idempotency_key }))
      .sort((a, b) => String(a.key).localeCompare(String(b.key)))).toEqual([
        { delta: -3, reason: 'generation', key: 'generation:generation' },
        { delta: 20, reason: 'purchase', key: 'runtime-grant' },
      ])
    const requestsAfterCompletion = served.length, replaySeen = f.completedIds('poll')
    await f.send('poll')
    expect(f.completedIds('poll').some(id => !replaySeen.includes(id))).toBe(true)
    expect(await snapshot(f.env)).toEqual(after)
    expect(served).toHaveLength(requestsAfterCompletion)
    expect(new Uint8Array(await (await f.env.MEDIA.get(outputKey))!.arrayBuffer())).toEqual(bytes)
    expect(await (await f.env.MEDIA.get('outputs/unrelated/keep.mp4'))!.text()).toBe('isolated-unrelated-output')
    expect(await (await f.env.MEDIA.get(backup))!.text()).toBe('isolated-existing-backup')
    expect(f.posts).toHaveLength(1); expect(f.denied).toEqual([])
  } finally {
    try { await f?.close() } finally {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections(); await closed
    }
  }
})
