import type { EmailOutboxStore, EmailOutboxRow, EmailOutboxFinish } from './email-outbox-store'
import { site } from '#/config/site'
import { isEmailTemplate, renderEmail, type EmailTemplate, type TemplateParams } from './email-templates'
import { createResendMailer } from './resend'
import { cleanSecret, createId, nowIso } from './util'

export type { EmailOutboxRow } from './email-outbox-store'

// 交易邮件发件箱：平台提供邮件能力与配置，共用服务不选择数据库或邮件绑定。
// 业务流程里先按 dedupe_key 写入 email_outbox（同一事件只会有一行），再立即尝试发送；
// 临时失败留在 pending 按退避重试，Cron 每 5 分钟补发。通知失败从不影响主流程。
// https://developers.cloudflare.com/email-service/api/send-emails/workers-api/

export const EMAIL_MAX_ATTEMPTS = 5
const RETRY_BASE_MS = 5 * 60_000

// 临时性错误，稍后重试可能成功；其它 E_ 错误码（发件域未验证、收件人被抑制、参数错误等）重试也没用
const RETRYABLE_CODES = new Set(['E_RATE_LIMIT_EXCEEDED', 'E_DAILY_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR'])

export type OutgoingEmail = {
  [K in EmailTemplate]: { key: string; template: K; to: string; params: TemplateParams[K]; userId?: string | null; locale?: string | null }
}[EmailTemplate]

export interface Mailer {
  send(message: {
    from: { email: string; name: string }
    to: string
    subject: string
    text: string
    html: string
    replyTo: string
  }): Promise<{ messageId: string }>
}

export interface EmailConfig {
  mailer: Mailer
  from: { email: string; name: string }
  siteUrl: string
  provider: 'resend' | 'cloudflare'
}

/** 原生入口提供完整存储和逐调用配置解析；不制造Env或回退D1。 */
export interface EmailDependencies {
  store: EmailOutboxStore
  config(): EmailConfig | null
}
/** 普通运行时配置不携带Workers binding。 */
export interface EmailConfiguration { from?: string; siteUrl: string; resendApiKey?: string }
/** 普通配置仅装配现有Resend mailer，密钥只留在发送闭包中。 */
export function resolveEmailConfig(input: EmailConfiguration): EmailConfig | null {
  const from = input.from?.trim(), key = cleanSecret(input.resendApiKey)
  if (!from || !key) return null
  return { mailer: createResendMailer(key), from: { email: from, name: site.brandName }, siteUrl: input.siteUrl, provider: 'resend' }
}

export type DeliveryResult = EmailOutboxFinish

// 一次发送尝试（row.attempts 已含本次）。不抛错，返回要写回的状态
export async function attemptDelivery(
  row: Pick<EmailOutboxRow, 'template' | 'to_email' | 'locale' | 'params' | 'attempts'>,
  config: EmailConfig,
  now = Date.now(),
): Promise<DeliveryResult> {
  if (!isEmailTemplate(row.template)) return { status: 'failed', subject: null, error: 'unknown_template', retryAt: null }
  let rendered
  try {
    rendered = renderEmail(row.template, JSON.parse(row.params), { siteUrl: config.siteUrl, locale: row.locale })
  } catch (error) {
    return { status: 'failed', subject: null, error: `render_failed: ${errorText(error)}`, retryAt: null }
  }
  try {
    const result = await config.mailer.send({
      from: config.from,
      to: row.to_email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      replyTo: rendered.replyTo,
    })
    return { status: 'sent', subject: rendered.subject, messageId: result.messageId }
  } catch (error) {
    const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : null
    const retryable = !code || RETRYABLE_CODES.has(code)
    const message = `${code ?? 'send_failed'}: ${errorText(error)}`.slice(0, 500)
    if (!retryable || row.attempts >= EMAIL_MAX_ATTEMPTS) return { status: 'failed', subject: rendered.subject, error: message, retryAt: null }
    // 5、15、45、135 分钟后重试
    const retryAt = new Date(now + RETRY_BASE_MS * 3 ** (row.attempts - 1)).toISOString()
    return { status: 'pending', subject: rendered.subject, error: message, retryAt }
  }
}

// 写入发件箱并立即尝试发送。返回 false 表示写入失败（已记录日志），调用方据此决定是否稍后再试
export async function sendEmails(deps: EmailDependencies, emails: OutgoingEmail[]) {
  if (!emails.length) return true
  let ids: string[]
  try {
    ids = await enqueueEmails(deps, emails)
  } catch (error) {
    console.error('email enqueue failed', emails.map((e) => e.key), error)
    return false
  }
  for (const id of ids) {
    try {
      await deliverEmail(deps, id)
    } catch (error) {
      // 状态没写回：租约到期后 Cron 会重试
      console.error('email delivery failed', id, error)
    }
  }
  return true
}

/** 业务负责稳定键、随机行身份和JSON序列化；入箱不渲染或调用外部发送。 */
export async function enqueueEmails(deps: EmailDependencies, emails: OutgoingEmail[]): Promise<string[]> {
  if (!emails.length) return []
  const configured = Boolean(deps.config()), now = nowIso()
  return deps.store.enqueue({ configured, now, rows: emails.map(email => ({
    id: createId('eml'), dedupeKey: email.key, template: email.template, toEmail: email.to,
    userId: email.userId ?? null, locale: email.locale ?? 'en', params: JSON.stringify(email.params),
  })) })
}

/** 外部发送至少一次；随机领取身份阻止过期结果覆盖，失去资格返回null而非已持久化状态。 */
export async function deliverEmail(deps: EmailDependencies, id: string) {
  const config = deps.config()
  if (!config) return null
  const now = Date.now(), claim = createId('emc')
  const row = await deps.store.claim({ id, claim, now: new Date(now).toISOString() })
  if (!row) return null
  const result = await attemptDelivery(row, config, now)
  const finished = await deps.store.finish({ id, claim, now: nowIso(), result })
  if (!finished) return null
  if (result.status === 'failed') console.error('email failed', row.template, id, result.error)
  return result.status
}

/** 候选计数不代表发送成功；逐封故障隔离后再清理，清理失败保留已提交投递结果。 */
export async function runEmailMaintenance(deps: EmailDependencies) {
  const due = await deps.store.dueIds(nowIso())
  for (const id of due) {
    try { await deliverEmail(deps, id) }
    catch (error) { console.error('email retry failed', id, error) }
  }
  await deps.store.purge(nowIso())
  return { retried: due.length }
}

/** failed/skipped先原子重置再投递；未配置仍保留原pending资格，HTTP配置拒绝由宿主处理。 */
export async function retryEmail(deps: EmailDependencies, id: string) {
  if (!await deps.store.reset({ id, now: nowIso() })) return null
  return (await deliverEmail(deps, id)) ?? 'pending'
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
