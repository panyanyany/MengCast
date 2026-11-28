import { createWorkersEmailDependencies } from '../../src/server/platform/workers-email'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enqueueEmails, sendEmails, resolveEmailConfig, type EmailConfig, type EmailDependencies, type OutgoingEmail } from '../../src/server/email'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const email = (key = 'order:trusted'): OutgoingEmail => ({ key, template: 'order_paid', to: 'buyer@example.com', userId: 'owner', locale: 'zh', params: { orderId: "ord_'中文", credits: 12, amount: '$9.90' } })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
/** 真双库存储，配置/发送为显式能力边界；本叶不声称原生投递服务已接线。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend), send = vi.fn(async () => ({ messageId: 'provider-id' }))
  const native = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  let config: EmailConfig | null = { mailer: { send }, from: { email: 'sender@example.com', name: 'Fixture' }, siteUrl: 'https://example.com', provider: 'resend' }
  let original: unknown, stack: string | undefined, calls = 0, configError: Error | undefined
  const deps: EmailDependencies = {
    store: { ...native, async enqueue(command) {
      try { return await native.enqueue(command) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error }
    } },
    config() { calls++; if (configError) throw configError; return config },
  }
  return { ...h, deps, send, enqueue: (rows = [email()]) => enqueueEmails(deps, rows),
    read: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key'),
    observe: () => ({ original, stack, calls }), configure: (value: boolean) => { config = value ? { mailer: { send }, from: { email: 'sender@example.com', name: 'Fixture' }, siteUrl: 'https://example.com', provider: 'resend' } : null },
    failConfig: (error: Error) => { configError = error } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生邮件入箱服务`, () => {
  it('生成真实ID、稳定key与可信字段，业务序列化params，归一缺省语言/用户但不渲染发送', async () => {
    const h = await setup(backend)
    try {
      const input = email(), guest: OutgoingEmail = { key: 'guest', template: 'generation_failed', to: 'guest@example.com', params: { generationId: 'gen', credits: 3 } }
      const ids = await h.enqueue([input, guest])
      expect(ids).toHaveLength(2); for (const id of ids) expect(id).toMatch(/^eml_/)
      const rows = await h.read(), paid = rows.find(row => row.dedupe_key === input.key)!, guestRow = rows.find(row => row.dedupe_key === 'guest')!
      expect(paid).toEqual({ id: ids[0], dedupe_key: input.key, template: input.template, to_email: input.to, user_id: 'owner', locale: 'zh', params: JSON.stringify(input.params), subject: null, status: 'pending', attempts: 0, next_attempt_at: expect.any(String), provider_message_id: null, last_error: null, created_at: expect.any(String), sent_at: null, delivery_claim: null })
      expect(paid.created_at).toBe(paid.next_attempt_at); expect(Number.isNaN(Date.parse(String(paid.created_at)))).toBe(false)
      expect(guestRow).toMatchObject({ id: ids[1], user_id: null, locale: 'en', params: JSON.stringify(guest.params), status: 'pending' })
      expect(h.send).not.toHaveBeenCalled(); expect(h.observe().calls).toBe(1)
    } finally { await h.close() }
  })
  it('每次解析配置：未配置可见skipped，配置后不覆盖旧key，仅新增待发送ID', async () => {
    const h = await setup(backend)
    try {
      h.configure(false); expect(await h.enqueue()).toEqual([])
      const skipped = await h.read()
      expect(skipped).toHaveLength(1); expect(skipped[0]).toMatchObject({ status: 'skipped', last_error: 'email_not_configured' })
      h.configure(true); const ids = await h.enqueue([email(), email('new-key')])
      expect(ids).toHaveLength(1); const rows = await h.read()
      expect(rows.find(row => row.dedupe_key === 'order:trusted')).toEqual(skipped[0])
      expect(rows.find(row => row.dedupe_key === 'new-key')).toMatchObject({ id: ids[0], status: 'pending', last_error: null })
      expect(h.observe().calls).toBe(2); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('批内/再次/12并发稳定key只一行和一个新增ID，不重复发送或覆盖内容', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all(Array.from({ length: 12 }, () => h.enqueue([email(), { ...email(), to: 'ignored@example.com' }])))
      const ids = results.flat(); expect(ids).toHaveLength(1)
      const before = await h.read(); expect(before).toHaveLength(1); expect(before[0]).toMatchObject({ id: ids[0], to_email: 'buyer@example.com' })
      expect(await h.enqueue()).toEqual([]); expect(await h.read()).toEqual(before); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('空数组不解析配置、不入箱；配置解析或JSON序列化失败原错传播且零写', async () => {
    const h = await setup(backend)
    try {
      const error = new Error('config dependency unavailable'); h.failConfig(error)
      expect(await h.enqueue([])).toEqual([]); expect(h.observe().calls).toBe(0)
      await expect(h.enqueue()).rejects.toBe(error); expect(await h.read()).toEqual([])
      const cyclic = email(); Object.assign(cyclic.params, { self: cyclic.params })
      await expect(enqueueEmails({ ...h.deps, config: () => null }, [cyclic])).rejects.toBeInstanceOf(TypeError)
      expect(await h.read()).toEqual([])
    } finally { await h.close() }
  })
  it('尾行真实CHECK入箱全退，服务保持原driver对象/stack不冒称skipped成功', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE enqueue_guard(ok INTEGER CONSTRAINT enqueue_tail_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER enqueue_tail BEFORE INSERT ON email_outbox WHEN NEW.dedupe_key='blocked' BEGIN INSERT INTO enqueue_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT enqueue_tail_check CHECK(dedupe_key<>'blocked')")
      const error: unknown = await h.enqueue([email(), email('blocked')]).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.observe().original)
      expect((error as Error).stack).toBe(h.observe().stack); expect(h.observe().stack).toBeTruthy()
      expect(await h.read()).toEqual([]); expect(h.send).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
})
it('普通配置只接Resend且复用现mailer；空白地址/key禁用，不把密钥放配置响应', async () => {
  expect(resolveEmailConfig({ siteUrl: 'https://example.com', from: ' ', resendApiKey: 'fixture-key' })).toBeNull()
  expect(resolveEmailConfig({ siteUrl: 'https://example.com', from: 'from@example.com' })).toBeNull()
  const fetch = vi.fn(async () => new Response('{"id":"fixture-message"}', { status: 200 })); vi.stubGlobal('fetch', fetch)
  const config = resolveEmailConfig({ siteUrl: 'https://example.com', from: ' from@example.com ', resendApiKey: ' fixture-key\n' })
  expect(config).toMatchObject({ from: { email: 'from@example.com' }, siteUrl: 'https://example.com', provider: 'resend' })
  expect(JSON.stringify(config)).not.toContain('fixture-key')
  expect(await config!.mailer.send({ from: config!.from, to: 'to@example.com', subject: 'subject', text: 'text', html: '<p>text</p>', replyTo: 'reply@example.com' })).toEqual({ messageId: 'fixture-message' })
  expect(fetch).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer fixture-key' }) }))
})
it('默认Workers sendEmails新入箱后仍真实旧投递；重复key不发，空批早true', async () => {
  const h = await setup('d1'), send = vi.fn(async () => ({ messageId: 'workers-message' }))
  try {
    const env = { DB: h.d1, EMAIL_FROM: 'from@example.com', EMAIL: { send }, SITE_URL: 'https://example.com' } as unknown as Env
    expect(await sendEmails(h.deps, [])).toBe(true)
    expect(await sendEmails(createWorkersEmailDependencies(env), [email()])).toBe(true)
    expect(await h.read()).toEqual([expect.objectContaining({ dedupe_key: 'order:trusted', status: 'sent', attempts: 1, provider_message_id: 'workers-message', delivery_claim: null })])
    expect(await sendEmails(createWorkersEmailDependencies(env), [email()])).toBe(true); expect(send).toHaveBeenCalledOnce()
  } finally { await h.close() }
})
it('默认sendEmails真实入箱故障返回false并记录原异常，零投递零写', async () => {
  const h = await setup('d1'), log = vi.spyOn(console, 'error').mockImplementation(() => {}), send = vi.fn()
  try {
    await h.database.execute('CREATE TABLE send_guard(ok INTEGER CONSTRAINT send_enqueue_check CHECK(ok=1))')
    await h.database.execute('CREATE TRIGGER send_reject BEFORE INSERT ON email_outbox BEGIN INSERT INTO send_guard(ok) VALUES(0); END')
    const env = { DB: h.d1, EMAIL_FROM: 'from@example.com', EMAIL: { send }, SITE_URL: 'https://example.com' } as unknown as Env
    expect(await sendEmails(createWorkersEmailDependencies(env), [email()])).toBe(false)
    expect(log).toHaveBeenCalledWith('email enqueue failed', ['order:trusted'], expect.any(Error))
    expect(await h.read()).toEqual([]); expect(send).not.toHaveBeenCalled()
  } finally { await h.close() }
})
