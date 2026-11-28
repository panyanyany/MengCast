import { createWorkersEmailDependencies } from '../../src/server/platform/workers-email'
import { afterEach, expect, it, vi } from 'vitest'
import { runEmailMaintenance, retryEmail, type EmailDependencies, type EmailConfig, type Mailer } from '../../src/server/email'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T12:00:00.000Z', old = '2026-09-27T11:59:59.999Z', cutoff = '2026-09-27T12:00:00.000Z'
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
/** fake仅Date，不冻结PG网络timer；存储和全部发送状态写回都是真实原生执行。 */
async function setup(backend: BusinessBackend) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const h = await createBusinessHarness(backend), send = vi.fn(async (message: Parameters<Mailer['send']>[0]) => ({ messageId: 'provider:'+message.to }))
  const native = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  let configured = true, original: unknown, stack: string | undefined
  const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: 'https://example.com', provider: 'resend' }
  const capture = async <T>(work: () => Promise<T>) => { try { return await work() } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } }
  const deps: EmailDependencies = { config: () => configured ? config : null, store: { ...native,
    dueIds: at => capture(() => native.dueIds(at)), purge: at => capture(() => native.purge(at)), reset: command => capture(() => native.reset(command)),
    claim: command => capture(() => native.claim(command)), finish: command => capture(() => native.finish(command)),
  } }
  const markers = Array.from({ length: 9 }, (_, i) => h.d1 ? '?' : `$${i+1}`).join(',')
  return { ...h, deps, send, observe: () => ({ original, stack }), configure: (value: boolean) => { configured = value },
    read: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY id'),
    insert: (id: string, status = 'pending', next = now, created = now) => h.database.execute(
      `INSERT INTO email_outbox(id,dedupe_key,template,to_email,params,status,next_attempt_at,created_at,delivery_claim,attempts,last_error,subject) VALUES (${markers},4,'old-error','old subject')`,
      [id, id, 'generation_failed', id+'@example.com', '{"generationId":"gen","credits":3}', status, next, created, 'old-claim']) }
}
/** 未知故障到服务边界仍为驱动原对象，不吞成0/false或正常维护完成。 */
async function originalError(h: Awaited<ReturnType<typeof setup>>, work: () => Promise<unknown>) {
  const error: unknown = await work().catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(h.observe().original); expect((error as Error).stack).toBe(h.observe().stack); expect(h.observe().stack).toBeTruthy()
}
for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}维护按next升序只取50，真实发送后50sent/11pending，retried为候选数`, async () => {
    const h = await setup(backend)
    try {
      for (let i = 60; i >= 0; i--) await h.insert(`id${String(i).padStart(2, '0')}`, 'pending', new Date(Date.parse(now)-61000+i*1000).toISOString())
      expect(await runEmailMaintenance(h.deps)).toEqual({ retried: 50 })
      const rows = await h.read(); expect(rows.filter(row => row.status === 'sent')).toHaveLength(50); expect(rows.filter(row => row.status === 'pending')).toHaveLength(11)
      expect(h.send.mock.calls.map(([message]) => message.to)).toEqual(Array.from({ length: 50 }, (_, i) => `id${String(i).padStart(2, '0')}@example.com`))
      for (const row of rows.filter(row => row.status === 'sent')) expect(row).toMatchObject({ attempts: 5, delivery_claim: null, provider_message_id: 'provider:'+row.to_email })
    } finally { await h.close() }
  })
  it(`${backend}逐封真实写回故障记原错继续下一封，retried不等于成功数，最后strict30天清理`, async () => {
    const h = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await h.insert('a-bad', 'pending', old); await h.insert('b-good'); await h.insert('expired', 'failed', now, old); await h.insert('boundary', 'sent', old, cutoff)
      if (h.d1) {
        await h.database.execute('CREATE TABLE retry_guard(ok INTEGER CONSTRAINT retry_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER retry_reject BEFORE UPDATE ON email_outbox WHEN NEW.id='a-bad' AND NEW.status='sent' BEGIN INSERT INTO retry_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT retry_check CHECK(id<>'a-bad' OR status<>'sent')")
      expect(await runEmailMaintenance(h.deps)).toEqual({ retried: 2 })
      const rows = await h.read(); expect(rows.map(row => row.id)).toEqual(['a-bad', 'b-good', 'boundary'])
      expect(rows[0]).toMatchObject({ status: 'pending', attempts: 5, provider_message_id: null, delivery_claim: expect.any(String) })
      expect(rows[1]).toMatchObject({ status: 'sent', attempts: 5, delivery_claim: null }); expect(rows[2]).toMatchObject({ status: 'sent', created_at: cutoff })
      expect(log).toHaveBeenCalledWith('email retry failed', 'a-bad', h.observe().original); expect(h.send).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it(`${backend}未配置仍计候选但不领取/发送，未来和终态不入选，过期旧行仍清理`, async () => {
    const h = await setup(backend)
    try {
      h.configure(false); await h.insert('due'); await h.insert('equal'); await h.insert('future', 'pending', '2026-10-27T12:00:00.001Z'); await h.insert('sent', 'sent'); await h.insert('expired', 'failed', now, old)
      const before = (await h.read()).filter(row => row.id !== 'expired')
      expect(await runEmailMaintenance(h.deps)).toEqual({ retried: 2 }); expect(await h.read()).toEqual(before); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it(`${backend}failed/skipped真实reset后发送，pending/sent/missing不重试，重复不发`, async () => {
    const h = await setup(backend)
    try {
      for (const status of ['failed', 'skipped', 'pending', 'sent']) await h.insert(status, status)
      for (const id of ['failed', 'skipped']) expect(await retryEmail(h.deps, id)).toBe('sent')
      const rows = await h.read()
      for (const id of ['failed', 'skipped']) expect(rows.find(row => row.id === id)).toMatchObject({ status: 'sent', attempts: 1, last_error: null, delivery_claim: null, next_attempt_at: '2026-10-27T12:05:00.000Z', provider_message_id: 'provider:'+id+'@example.com' })
      for (const id of ['failed', 'skipped', 'pending', 'sent', 'missing']) expect(await retryEmail(h.deps, id)).toBeNull()
      expect(await h.read()).toEqual(rows); expect(h.send).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it(`${backend}无配置人工重试仍reset并返回pending，清旧claim；HTTP配置409归宿主`, async () => {
    const h = await setup(backend)
    try {
      h.configure(false); await h.insert('failed', 'failed', old); await h.insert('skipped', 'skipped', old)
      const before = await h.read()
      for (const id of ['failed', 'skipped']) expect(await retryEmail(h.deps, id)).toBe('pending')
      const expected = before.map(row => ({ ...row, status: 'pending', attempts: 0, last_error: null, next_attempt_at: now, delivery_claim: null }))
      expect(await h.read()).toEqual(expected); expect(h.send).not.toHaveBeenCalled()
      expect(await retryEmail(h.deps, 'failed')).toBeNull(); expect(await h.read()).toEqual(expected)
    } finally { await h.close() }
  })
  it(`${backend}12并发人工retry只有一次reset和一次真实发送，最终尝试数1`, async () => {
    const h = await setup(backend)
    try {
      await h.insert('failed', 'failed')
      const results = await Promise.all(Array.from({ length: 12 }, () => retryEmail(h.deps, 'failed')))
      expect(results.filter(result => result === 'sent')).toHaveLength(1); expect(results.filter(result => result === null)).toHaveLength(11)
      expect((await h.read())[0]).toMatchObject({ status: 'sent', attempts: 1, delivery_claim: null }); expect(h.send).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })
  it(`${backend}due真实缺表原对象传播，不报告正常维护完成`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_outbox')
      await originalError(h, () => runEmailMaintenance(h.deps)); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  for (const phase of ['reset', 'purge'] as const) it(`${backend}真实${phase} CHECK原错；reset零发送，purge不能声称先前发送回滚`, async () => {
    const h = await setup(backend)
    try {
      await h.insert('failed', 'failed', now, old); if (phase === 'purge') await h.insert('due')
      const before = await h.read()
      await h.database.execute('CREATE TABLE service_guard(ok INTEGER CONSTRAINT service_maintenance_check CHECK(ok=1))')
      if (h.d1) await h.database.execute(`CREATE TRIGGER service_reject BEFORE ${phase === 'reset' ? 'UPDATE' : 'DELETE'} ON email_outbox BEGIN INSERT INTO service_guard(ok) VALUES(0); END`)
      else {
        await h.database.execute('CREATE FUNCTION service_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO service_guard(ok) VALUES(0); RETURN OLD; END $$')
        await h.database.execute(`CREATE TRIGGER service_reject BEFORE ${phase === 'reset' ? 'UPDATE' : 'DELETE'} ON email_outbox FOR EACH ROW EXECUTE FUNCTION service_reject()`)
      }
      await originalError(h, () => phase === 'reset' ? retryEmail(h.deps, 'failed') : runEmailMaintenance(h.deps))
      if (phase === 'reset') { expect(await h.read()).toEqual(before); expect(h.send).not.toHaveBeenCalled() }
      else { expect((await h.read()).find(row => row.id === 'failed')).toEqual(before.find(row => row.id === 'failed')); expect((await h.read()).find(row => row.id === 'due')).toMatchObject({ status: 'sent', attempts: 5 }); expect(h.send).toHaveBeenCalledOnce() }
    } finally { await h.close() }
  })
}
it('默认Workers维护与人工重试走完整真实D1能力，显式平台能力', async () => {
  const h = await setup('d1')
  try {
    await h.insert('due'); await h.insert('failed', 'failed')
    const env = { DB: h.d1, EMAIL_FROM: 'from@example.com', SITE_URL: 'https://example.com', EMAIL: { send: h.send } } as unknown as Env
    expect(await runEmailMaintenance(createWorkersEmailDependencies(env))).toEqual({ retried: 1 }); expect(await retryEmail(createWorkersEmailDependencies(env), 'failed')).toBe('sent')
    for (const row of await h.read()) expect(row).toMatchObject({ status: 'sent', delivery_claim: null, provider_message_id: 'provider:'+row.to_email })
    expect(h.send).toHaveBeenCalledTimes(2)
  } finally { await h.close() }
})
