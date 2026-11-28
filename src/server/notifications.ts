import { formatPrice, site } from '#/config/site'
import { runEmailMaintenance, sendEmails, enqueueEmails, type OutgoingEmail, type EmailDependencies } from './email'
import { outputExpiresAt } from './retention'
import type { GenerationRow, OrderRow, TakedownRow } from './domain/rows'
import type { NotificationQueryStore, NotificationReminderStore, NotificationRecipient } from './notification-query-store'

/** 通知入口显式接收完整原生查询、邮件、管理员与聊天能力。 */
export interface NotificationDependencies {
  query: NotificationQueryStore & NotificationReminderStore
  email: EmailDependencies
  adminEmails(): string[]
  chat(text: string): Promise<void>
}

// 业务事件与收件人组成稳定dedupe_key，保证同事件一条发件箱记录；租约过期可能重复外部发送。
// 业务通知失败只记日志，不影响主流程；提醒和维护保留各自的错误边界。

// 举报截止前多久提醒管理员
export const REMIND_BEFORE_HOURS = 12
// 这些失败不发“生成失败”邮件：被下架的另有 content_removed；入队失败时接口直接报错，用户当场可见
const SILENT_FAILURES = new Set(['content_removed', 'enqueue_failed'])

/** 最佳努力只保留原异常日志，不改变已提交业务，也不伪造发送成功。 */
async function safely(label: string, run: () => Promise<unknown>) {
  try {
    await run()
  } catch (error) {
    console.error(`notify ${label} failed`, error)
  }
}

// 每个管理员一封（固定中文），key 加上收件人
export function adminAlerts(deps: NotificationDependencies, key: string, build: (to: string) => Omit<OutgoingEmail, 'key' | 'to'>) {
  return deps.adminEmails().map((to) => ({ ...build(to), key: `${key}:${to}`, to, locale: 'zh' }) as OutgoingEmail)
}

/** 旧即时通知与严格入箱共用同一文案和稳定业务去重键。 */
function generationFailureEmail(generation: GenerationRow, user: NotificationRecipient): OutgoingEmail {
  return { key: `generation_failed:${generation.id}`, template: 'generation_failed', to: user.email,
    userId: user.id, locale: user.locale, params: { generationId: generation.id, credits: generation.credits_cost } }
}

/** DLQ仅保证持久入箱；错误必须传播，让已提交退款的重投补齐通知。 */
export async function enqueueGenerationFailureNotification(deps: NotificationDependencies, generationId: string) {
  const generation = await deps.query.generationById(generationId)
  if (!generation || generation.status !== 'failed' || !generation.refunded || SILENT_FAILURES.has(generation.error_code ?? '')) return
  const user = await deps.query.activeRecipient(generation.user_id)
  if (user) await enqueueEmails(deps.email, [generationFailureEmail(generation, user)])
}

export function notifyGenerationFinished(deps: NotificationDependencies, generationId: string) {
  return safely('generation', async () => {
    const generation = await deps.query.generationById(generationId)
    if (!generation) return
    const user = await deps.query.activeRecipient(generation.user_id)
    if (!user) return
    if (generation.status === 'succeeded') {
      await sendEmails(deps.email, [
        {
          key: `generation_succeeded:${generation.id}`,
          template: 'generation_succeeded',
          to: user.email,
          userId: user.id,
          locale: user.locale,
          params: { generationId: generation.id, expiresAt: outputExpiresAt(generation.completed_at) },
        },
      ])
    } else if (generation.status === 'failed' && generation.refunded && !SILENT_FAILURES.has(generation.error_code ?? '')) {
      await sendEmails(deps.email, [generationFailureEmail(generation, user)])
    }
  })
}

// 付款即时通知的消息（发给站长，固定中文）
export function paidChatText(order: OrderRow) {
  const amount = formatPrice(order.paid_amount_cents ?? order.amount_cents, order.paid_currency ?? order.currency)
  return [
    `【${site.brandName}】新付款 ${amount}`,
    `${order.subscription_id ? '订阅' : '积分包'} ${order.package_id} · ${order.credits} 积分`,
    `来源 ${order.source ?? 'direct'}${order.country ? ` · ${order.country}` : ''}`,
    `订单 ${order.id}`,
  ].join('\n')
}

// 只在订单首次入账时调用（processPaymentEvent 返回 processed、后台补单），重放的 webhook 不会重复通知
export function notifyOrderPaid(deps: NotificationDependencies, orderId: string) {
  return safely('order', async () => {
    const order = await deps.query.paidOrderById(orderId)
    if (!order) return
    await safely('order chat', () => deps.chat(paidChatText(order)))
    const user = await deps.query.activeRecipient(order.user_id)
    if (!user) return
    await sendEmails(deps.email, [
      {
        key: `order_paid:${order.id}`,
        template: 'order_paid',
        to: user.email,
        userId: user.id,
        locale: user.locale,
        params: {
          orderId: order.id,
          credits: order.credits,
          amount: formatPrice(order.paid_amount_cents ?? order.amount_cents, order.paid_currency ?? order.currency),
        },
      },
    ])
  })
}

const DISPUTE_TITLE = { opened: '收到争议', won: '争议胜诉', lost: '争议败诉', closed: '争议关闭', fraud_warning: '欺诈预警' } as const

// 支付争议（拒付）和欺诈预警：只通知管理员（邮件 + 聊天群），同一争议同一阶段只发一次。
// 只在事件首次处理成功时调用，重放的 webhook 不会重复通知
export function notifyDispute(
  deps: NotificationDependencies,
  input: {
    orderId: string
    stage: 'opened' | 'won' | 'lost' | 'closed' | 'fraud_warning'
    order: OrderRow // 事务处理后的通知上下文，不再限制只查询paid订单。
    key: string // 争议编号，没有时用支付编号
    credits: number
    amountCents: number | null
    reason: string | null
    detail: string | null
  },
) {
  return safely('dispute', async () => {
    const order = input.order
    if (!order) return
    const currency = order.paid_currency ?? order.currency
    const amount = formatPrice(input.amountCents ?? order.paid_amount_cents ?? order.amount_cents, currency)
    const text = [`【${site.brandName}】${DISPUTE_TITLE[input.stage]} ${amount}`, `订单 ${order.id} · 回收/补回 ${input.credits} 积分`, input.reason ?? '', input.detail ?? '']
    await safely('dispute chat', () => deps.chat(text.filter(Boolean).join('\n')))
    await sendEmails(
      deps.email,
      adminAlerts(deps, `admin_dispute:${input.stage}:${input.key}`, () => ({
        template: 'admin_dispute',
        params: { orderId: order.id, stage: input.stage, credits: input.credits, amount, reason: input.reason, detail: input.detail },
      })),
    )
  })
}

type NewTakedown = Pick<TakedownRow, 'id' | 'reporter_email' | 'reporter_user_id' | 'locale' | 'reason' | 'generation_id' | 'due_at'> & {
  receipt: boolean
  signature?: string | null
}

// 举报人收回执（receipt 为 true 时），管理员收“新举报”
export function notifyTakedownCreated(deps: NotificationDependencies, report: NewTakedown) {
  return safely('takedown created', () => {
    return sendEmails(deps.email, [
      ...(report.receipt
        ? [
            {
              key: `takedown_received:${report.id}`,
              template: 'takedown_received' as const,
              to: report.reporter_email,
              userId: report.reporter_user_id,
              locale: report.locale,
              params: { reportId: report.id, dueAt: report.due_at },
            },
          ]
        : []),
      ...adminAlerts(deps, `admin_takedown:${report.id}:new`, () => ({
        template: 'admin_takedown',
        params: { reportId: report.id, stage: 'new', reason: report.reason, signature: report.signature, generationId: report.generation_id, dueAt: report.due_at },
      })),
    ])
  })
}

/** 稳定事件编号独立于可空举报行；作者责任沿已冻结owners传递。 */
export interface TakedownResolutionNotification {
  reportId: string
  report: Pick<TakedownRow, 'id' | 'reporter_email' | 'reporter_user_id' | 'locale'> | null
  outcome: 'removed' | 'rejected'
  owners: Array<{ userId: string; videos: number }>
}

/** 合同错误直接拒绝；已提交业务的通知依赖故障保持既有best-effort边界。 */
export async function notifyTakedownResolution(deps: NotificationDependencies, input: TakedownResolutionNotification): Promise<void> {
  const { reportId, report, outcome, owners } = input
  if (report !== null && report.id !== reportId) throw new Error('Takedown notification report does not match stable report id')
  return safely('takedown resolved', async () => {
    const emails: OutgoingEmail[] = report === null ? [] : [{
      key: `takedown_resolved:${reportId}`,
      template: 'takedown_resolved',
      to: report.reporter_email,
      userId: report.reporter_user_id,
      locale: report.locale,
      params: { reportId, outcome },
    }]
    for (const owner of owners) {
      // 没有真实report时不能推断原举报人身份；冻结作者责任仍逐一处理。
      if (report !== null && owner.userId === report.reporter_user_id) continue
      const user = await deps.query.activeRecipient(owner.userId)
      if (!user) continue
      emails.push({
        key: `content_removed:${reportId}:${user.id}`,
        template: 'content_removed',
        to: user.email,
        userId: user.id,
        locale: user.locale,
        params: { reportId, videos: owner.videos },
      })
    }
    await sendEmails(deps.email, emails)
  })
}

/** 举报行兼容入口；稳定编号来自真实举报行，能力由宿主显式提供。 */
export function notifyTakedownResolved(
  deps: NotificationDependencies,
  report: Pick<TakedownRow, 'id' | 'reporter_email' | 'reporter_user_id' | 'locale'>,
  outcome: 'removed' | 'rejected',
  owners: Array<{ userId: string; videos: number }> = [],
) {
  return notifyTakedownResolution(deps, { reportId: report.id, report, outcome, owners })
}

// 新留言提醒管理员；不给留言人发自动回复（表单可填任意邮箱，避免被用来向第三方发信）
export function notifyContactMessage(deps: NotificationDependencies, message: { id: string; email: string; topic: string; message: string }) {
  return safely('contact', () => {
    return sendEmails(
      deps.email,
      adminAlerts(deps, `admin_contact:${message.id}`, () => ({
        template: 'admin_contact',
        params: { messageId: message.id, topic: message.topic, email: message.email, message: message.message },
      })),
    )
  })
}

// 未处理的举报：截止前 REMIND_BEFORE_HOURS 小时提醒一次（stage 1），超时再提醒一次（stage 2）。
// 停机后才跑到时直接发最新阶段；邮件写入失败则不推进 stage，下次 Cron 重试
export async function runTakedownReminders(deps: NotificationDependencies, options: { now?: number; takedownId?: string } = {}) {
  const now = options.now ?? Date.now()
  const rows = await deps.query.dueReminders({ dueBefore: new Date(now + REMIND_BEFORE_HOURS * 3600_000).toISOString(), takedownId: options.takedownId })
  let reminded = 0
  for (const report of rows) {
    const stage = Date.parse(report.due_at) <= now ? 2 : 1
    if (stage <= report.reminder_stage) continue
    const stageName = stage === 2 ? 'overdue' : 'due_soon'
    const ok = await sendEmails(
      deps.email,
      adminAlerts(deps, `admin_takedown:${report.id}:${stageName}`, () => ({
        template: 'admin_takedown',
        params: { reportId: report.id, stage: stageName, reason: report.reason, generationId: report.generation_id, dueAt: report.due_at },
      })),
    )
    if (!ok) continue
    await deps.query.advanceReminder({ id: report.id, stage })
    // 保留原计数：成功入箱后尝试推进的候选数，不是并发写入胜出数。
    reminded++
  }
  return { reminded }
}

// Cron（每 5 分钟）：举报提醒 + 邮件补发与清理
export async function runNotificationCron(deps: NotificationDependencies) {
  await safely('takedown reminders', () => runTakedownReminders(deps))
  const result = await runEmailMaintenance(deps.email)
  if (result.retried) console.log('email retry', result)
}
