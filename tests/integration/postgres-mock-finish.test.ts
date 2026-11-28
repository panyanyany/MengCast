import { expect, it } from 'vitest'
import { S3ServiceException } from '@aws-sdk/client-s3'
import { setupPostgresMockFinish } from './postgres-mock-finish-fixture'

for (const count of [1, 5]) it(`PG HTTP polls=${count}实际SDK模板GET→PUT，唯一完成/通知且重放保对象`, async () => {
  const f = await setupPostgresMockFinish()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let task: Promise<Response> | undefined
  try {
    f.s3.holdGets(gate); const before = await f.snapshot(); expect(Object.keys(before)).toHaveLength(19)
    task = Promise.resolve(f.request('owner', count))
    await expect.poll(() => f.s3.requests.filter(r => r.method === 'GET' && r.key === 'templates/source.mp4').length, { timeout: 5000 }).toBe(count)
    release(); f.s3.holdGets(undefined)
    const response = await task; expect(response.status).toBe(200); expect(await response.json()).toEqual({ ok: true })
    expect(f.s3.requests.filter(r => r.method === 'PUT' && r.key === f.output)).toHaveLength(count)
    expect(f.s3.requests.every(r => r.signed)).toBe(true)
    expect(f.s3.requests.filter(r => r.method === 'PUT').every(r => r.contentType === 'video/mp4')).toBe(true)
    const output = await f.s3.storage.get(f.output)
    expect(output).not.toBeNull(); expect(new Uint8Array(await new Response(output!.body).arrayBuffer())).toEqual(f.bytes)
    const after = await f.snapshot()
    const changed = { ...before.generations.find(r => r.id === 'generation'), status: 'succeeded',
      provider_meta: { mockOutcome: null, readyAt: 0, sourceKey: 'templates/source.mp4' }, output_r2_key: f.output,
      provider_cost_cents: 0, completed_at: expect.any(String), updated_at: expect.any(String) }
    expect({ ...after, email_outbox: before.email_outbox }).toEqual({ ...before, generations: before.generations.map(r => r.id === 'generation' ? changed : r) })
    expect(await f.h.database.query('SELECT dedupe_key,template,status,to_email,user_id FROM email_outbox')).toEqual([
      { dedupe_key: 'generation_succeeded:generation', template: 'generation_succeeded', status: 'skipped', to_email: 'owner@example.test', user_id: 'owner' },
    ])
    for (const userId of ['owner', 'other']) expect(await f.h.read({ userId, orderId: 'missing', generationId: userId === 'owner' ? 'generation' : 'other-generation' }))
      .toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    const requests = f.s3.requests.length
    expect((await f.request('owner', count)).status).toBe(200); expect(await f.snapshot()).toEqual(after)
    expect(f.s3.requests).toHaveLength(requests); expect(f.s3.objects.get(f.output)).toEqual(f.bytes)
  } finally { release(); await task?.catch(() => {}); await f.close() }
})
it('wrong owner404/非法poll400/可信远端404不执行SDK或改表', async () => {
  const f = await setupPostgresMockFinish()
  try {
    const before = await f.snapshot()
    expect((await f.request('other', 5)).status).toBe(404)
    for (const count of [0, 6, 1.2]) expect((await f.request('owner', count)).status).toBe(400)
    expect((await f.request('owner', 5, '203.0.113.8')).status).toBe(404)
    expect(await f.snapshot()).toEqual(before); expect(f.s3.requests).toEqual([])
  } finally { await f.close() }
})
it('实际SDK模板404触原路唯一退款/failed邮件，重放零新对象操作', async () => {
  const f = await setupPostgresMockFinish()
  try {
    await f.s3.storage.delete('templates/source.mp4'); f.s3.requests.length = 0
    expect((await f.request('owner', 5)).status).toBe(200)
    expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20, generation: 'failed' })
    expect(await f.h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'")).toEqual([{ delta: 10, idempotency_key: 'generation_refund:generation' }])
    expect(await f.h.database.query('SELECT dedupe_key,template,status FROM email_outbox')).toEqual([{ dedupe_key: 'generation_failed:generation', template: 'generation_failed', status: 'skipped' }])
    const after = await f.snapshot(), count = f.s3.requests.length
    expect((await f.request('owner', 5)).status).toBe(200); expect(await f.snapshot()).toEqual(after); expect(f.s3.requests).toHaveLength(count)
    expect(f.s3.objects.has(f.output)).toBe(false)
  } finally { await f.close() }
})
for (const method of ['GET', 'PUT'] as const) it(`实际SDK ${method}故障原对象/stack贯穿HTTP500，恢复重试完成`, async () => {
  const f = await setupPostgresMockFinish()
  try {
    const before = await f.snapshot(); f.s3.failMethod(method)
    expect((await f.request('owner', 1)).status).toBe(500)
    expect(f.s3.errors).toHaveLength(1); const original = f.s3.errors[0]!
    expect(original.error).toBeInstanceOf(S3ServiceException); expect(f.caught()).toBe(original.error)
    expect(f.caught() instanceof Error ? (f.caught() as Error).stack : undefined).toBe(original.stack)
    expect(original.stack).toBeTruthy()
    const expected = { ...before, generations: before.generations.map(r => r.id === 'generation'
      ? { ...r, provider_meta: { mockOutcome: null, readyAt: 0, sourceKey: 'templates/source.mp4' } } : r) }
    expect(await f.snapshot()).toEqual(expected)
    f.s3.failMethod(undefined); expect((await f.request('owner', 1)).status).toBe(200)
    expect(f.s3.objects.get(f.output)).toEqual(f.bytes)
    expect((await f.snapshot()).email_outbox).toHaveLength(1)
  } finally { await f.close() }
})
