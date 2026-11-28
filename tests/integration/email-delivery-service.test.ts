import { createWorkersEmailDependencies } from '../../src/server/platform/workers-email'
import { afterEach, expect, it, vi } from 'vitest'
import { deliverEmail, sendEmails, type EmailDependencies, type EmailConfig, type OutgoingEmail } from '../../src/server/email'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T12:00:00.000Z', later = '2026-10-27T12:05:00.000Z'
/** 仅控制Date，不冻结PG网络timer；屏障明确控制外部发送完成顺序。 */
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
/** 使用真实存储和受控Mailer；配置与错误观测不替代任何DB结果。 */
async function setup(backend: BusinessBackend) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const h = await createBusinessHarness(backend), send = vi.fn(async () => ({ messageId: 'provider-new' }))
  const native = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  const config: EmailConfig = { mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' }, siteUrl: 'https://example.com', provider: 'resend' }
  let configured = true, original: unknown, stack: string | undefined
  const claims: string[] = []
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const deps: EmailDependencies = { config: () => configured ? config : null, store: { ...native,
    async claim(command) { claims.push(command.claim); try { return await native.claim(command) } catch (error) { capture(error); throw error } },
    async finish(command) { try { return await native.finish(command) } catch (error) { capture(error); throw error } },
  } }
  await native.enqueue({ rows: [{ id: 'email', dedupeKey: 'event', template: 'order_paid', toEmail: 'owner@example.com', userId: null, locale: 'zh', params: '{"orderId":"order","credits":12,"amount":"$9.90"}' }], configured: true, now })
  return { ...h, native, send, deps, claims, config, configure: (value: boolean) => { configured = value }, observe: () => ({ original, stack }),
    read: () => h.database.first<Record<string, unknown>>("SELECT * FROM email_outbox WHERE id='email'") }
}
it('Workers平台工厂实际入口：租约过期较新结果完成后，旧发送不得覆盖新结果或冒称已持久化', async () => {
  const h = await setup('d1'), entered = deferred<void>(), release = deferred<{ messageId: string }>()
  h.send.mockImplementationOnce(async () => { entered.resolve(); return release.promise })
  const env = { DB: h.d1, EMAIL_FROM: 'from@example.com', SITE_URL: 'https://example.com', EMAIL: { send: h.send } } as unknown as Env
  let pending: ReturnType<typeof deliverEmail> | undefined
  try {
    pending = deliverEmail(createWorkersEmailDependencies(env), 'email'); await entered.promise
    vi.setSystemTime(later)
    expect(await deliverEmail(createWorkersEmailDependencies(env), 'email')).toBe('sent')
    const newer = await h.read(); expect(newer).toMatchObject({ status: 'sent', attempts: 2, provider_message_id: 'provider-new' })
    release.resolve({ messageId: 'provider-OLD' }); const oldResult = await pending
    expect(await h.read()).toEqual(newer); expect(oldResult).toBeNull()
    expect(h.send).toHaveBeenCalledTimes(2)
  } finally { release.resolve({ messageId: 'cleanup' }); await pending?.catch(() => {}); await h.close() }
})
for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}未配置/未到期/missing/终态不领不发，配置按每次调用解析`, async () => {
    const h = await setup(backend)
    try {
      const before = await h.read(); h.configure(false)
      expect(await deliverEmail(h.deps, 'email')).toBeNull(); expect(await h.read()).toEqual(before); expect(h.claims).toEqual([])
      h.configure(true); expect(await deliverEmail(h.deps, 'missing')).toBeNull()
      await h.database.execute(`UPDATE email_outbox SET next_attempt_at='${later}' WHERE id='email'`)
      const future = await h.read(); expect(await deliverEmail(h.deps, 'email')).toBeNull(); expect(await h.read()).toEqual(future)
      for (const status of ['sent', 'failed', 'skipped']) {
        await h.database.execute(`UPDATE email_outbox SET status='${status}',next_attempt_at='${now}' WHERE id='email'`)
        const terminal = await h.read(); expect(await deliverEmail(h.deps, 'email')).toBeNull(); expect(await h.read()).toEqual(terminal)
      }
      expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it(`${backend}12并发仅一发送；随机claim不复用，sent完整写回清身份，重复不发`, async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all(Array.from({ length: 12 }, () => deliverEmail(h.deps, 'email')))
      expect(results.filter(result => result === 'sent')).toHaveLength(1); expect(results.filter(result => result === null)).toHaveLength(11)
      expect(h.send).toHaveBeenCalledOnce(); expect(new Set(h.claims).size).toBe(12)
      for (const claim of h.claims) expect(claim).toMatch(/^emc_/)
      expect(await h.read()).toMatchObject({ status: 'sent', attempts: 1, provider_message_id: 'provider-new', subject: '12 个积分已到账', sent_at: now, delivery_claim: null })
      expect(await deliverEmail(h.deps, 'email')).toBeNull(); expect(h.send).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })
  it(`${backend}过期旧发送完成返回null，不能覆盖新身份sent结果`, async () => {
    const h = await setup(backend), entered = deferred<void>(), release = deferred<{ messageId: string }>()
    h.send.mockImplementationOnce(async () => { entered.resolve(); return release.promise })
    let pending: ReturnType<typeof deliverEmail> | undefined
    try {
      pending = deliverEmail(h.deps, 'email'); await entered.promise
      expect(await h.read()).toMatchObject({ status: 'pending', attempts: 1, next_attempt_at: later, delivery_claim: h.claims[0] })
      vi.setSystemTime(later); expect(await deliverEmail(h.deps, 'email')).toBe('sent')
      const newer = await h.read(); release.resolve({ messageId: 'provider-OLD' })
      expect(await pending).toBeNull(); expect(await h.read()).toEqual(newer)
      expect(new Set(h.claims).size).toBe(2); expect(h.send).toHaveBeenCalledTimes(2)
    } finally { release.resolve({ messageId: 'cleanup' }); await pending?.catch(() => {}); await h.close() }
  })
  it(`${backend}新发送failed后人工reset再发送，attempts同为1的ABA仍拒绝旧结果`, async () => {
    const h = await setup(backend), entered = deferred<void>(), release = deferred<{ messageId: string }>()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.send.mockImplementationOnce(async () => { entered.resolve(); return release.promise }).mockRejectedValueOnce(Object.assign(new Error('permanent'), { code: 'E_SUPPRESSED' })).mockResolvedValueOnce({ messageId: 'after-reset' })
    let pending: ReturnType<typeof deliverEmail> | undefined
    try {
      pending = deliverEmail(h.deps, 'email'); await entered.promise
      vi.setSystemTime(later); expect(await deliverEmail(h.deps, 'email')).toBe('failed')
      expect(await h.read()).toMatchObject({ status: 'failed', attempts: 2, delivery_claim: null })
      expect(await h.native.reset({ id: 'email', now: later })).toBe(true)
      expect(await deliverEmail(h.deps, 'email')).toBe('sent')
      const newest = await h.read(); expect(newest).toMatchObject({ status: 'sent', attempts: 1, provider_message_id: 'after-reset' })
      release.resolve({ messageId: 'provider-OLD' }); expect(await pending).toBeNull(); expect(await h.read()).toEqual(newest)
      expect(new Set(h.claims).size).toBe(3); expect(h.send).toHaveBeenCalledTimes(3)
    } finally { release.resolve({ messageId: 'cleanup' }); await pending?.catch(() => {}); await h.close() }
  })
  it(`${backend}临时失败按原5/15分钟退避，第5次终态；渲染坏JSON失败不外发`, async () => {
    const h = await setup(backend); vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      h.send.mockRejectedValue(new Error('network unavailable'))
      expect(await deliverEmail(h.deps, 'email')).toBe('pending')
      expect(await h.read()).toMatchObject({ attempts: 1, next_attempt_at: later, last_error: 'send_failed: network unavailable', delivery_claim: null })
      vi.setSystemTime(later); expect(await deliverEmail(h.deps, 'email')).toBe('pending')
      expect(await h.read()).toMatchObject({ attempts: 2, next_attempt_at: '2026-10-27T12:20:00.000Z' })
      await h.database.execute(`UPDATE email_outbox SET attempts=4,next_attempt_at='${later}' WHERE id='email'`)
      expect(await deliverEmail(h.deps, 'email')).toBe('failed'); expect(await h.read()).toMatchObject({ status: 'failed', attempts: 5, delivery_claim: null })
      await h.native.reset({ id: 'email', now: later }); await h.database.execute("UPDATE email_outbox SET params='{' WHERE id='email'")
      const calls = h.send.mock.calls.length
      expect(await deliverEmail(h.deps, 'email')).toBe('failed')
      expect(await h.read()).toMatchObject({ status: 'failed', attempts: 1, last_error: expect.stringContaining('render_failed:'), delivery_claim: null })
      expect(h.send).toHaveBeenCalledTimes(calls)
    } finally { await h.close() }
  })
  for (const phase of ['claim', 'finish'] as const) it(`${backend}真实${phase}约束故障原对象到服务边界，不误标sent`, async () => {
    const h = await setup(backend)
    try {
      const before = await h.read()
      if (h.d1) {
        await h.database.execute('CREATE TABLE delivery_guard(ok INTEGER CONSTRAINT delivery_check CHECK(ok=1))')
        await h.database.execute(`CREATE TRIGGER delivery_reject BEFORE UPDATE ON email_outbox WHEN ${phase === 'claim' ? 'NEW.attempts>0' : "NEW.status='sent'"} BEGIN INSERT INTO delivery_guard(ok) VALUES(0); END`)
      } else await h.database.execute(`ALTER TABLE email_outbox ADD CONSTRAINT delivery_check CHECK(${phase === 'claim' ? 'attempts=0' : "status<>'sent'"})`)
      const error: unknown = await deliverEmail(h.deps, 'email').catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.observe().original); expect((error as Error).stack).toBe(h.observe().stack)
      if (phase === 'claim') { expect(await h.read()).toEqual(before); expect(h.send).not.toHaveBeenCalled() }
      else { expect(await h.read()).toMatchObject({ status: 'pending', attempts: 1, delivery_claim: h.claims[0], provider_message_id: null }); expect(h.send).toHaveBeenCalledOnce() }
    } finally { await h.close() }
  })
  it(`${backend}sendEmails原生同组store/config入箱投递；逐封DB失败记原错仍处理下一封`, async () => {
    const h = await setup(backend), log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const email = (key: string): OutgoingEmail => ({ key, template: 'generation_failed', to: 'buyer@example.com', params: { generationId: key, credits: 3 } })
    try {
      expect(await sendEmails(h.deps, [email('first'), email('first')])).toBe(true)
      expect(h.send).toHaveBeenCalledOnce()
      expect(await sendEmails(h.deps, [email('first')])).toBe(true); expect(h.send).toHaveBeenCalledOnce()
      if (h.d1) {
        await h.database.execute('CREATE TABLE send_delivery_guard(ok INTEGER CONSTRAINT send_delivery_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER send_delivery_reject BEFORE UPDATE ON email_outbox WHEN NEW.dedupe_key='bad' AND NEW.status='sent' BEGIN INSERT INTO send_delivery_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT send_delivery_check CHECK(dedupe_key<>'bad' OR status<>'sent')")
      expect(await sendEmails(h.deps, [email('bad'), email('good')])).toBe(true)
      const rows = await h.database.query<Record<string, unknown>>("SELECT * FROM email_outbox WHERE dedupe_key IN ('bad','good') ORDER BY dedupe_key")
      expect(rows[0]).toMatchObject({ dedupe_key: 'bad', status: 'pending', attempts: 1, provider_message_id: null, delivery_claim: expect.any(String) })
      expect(rows[1]).toMatchObject({ dedupe_key: 'good', status: 'sent', attempts: 1, provider_message_id: 'provider-new', delivery_claim: null })
      expect(log).toHaveBeenCalledWith('email delivery failed', rows[0]!.id, h.observe().original)
      expect(h.send).toHaveBeenCalledTimes(3)
      h.configure(false); expect(await sendEmails(h.deps, [email('skipped')])).toBe(true)
      expect(await h.database.first("SELECT status FROM email_outbox WHERE dedupe_key='skipped'")).toEqual({ status: 'skipped' })
      expect(h.send).toHaveBeenCalledTimes(3)
    } finally { await h.close() }
  })
}
