import { site } from '#/config/site'
import { notifyTakedownCreated } from './notifications'
import type { TakedownCreateStore } from './takedown-create-store'
import type { UserRow } from './domain/rows'
import { ApiError, createId } from './util'

export const TAKEDOWN_REASONS = ['intimate', 'impersonation', 'minor', 'copyright', 'other'] as const

export interface TakedownInput {
  name: string
  email: string
  contentRef: string
  reason: string
  details: string
  isDepicted: boolean
  // 善意声明（TAKE IT DOWN Act 等要求举报人声明内容未经同意）
  attest: boolean
  signature: string // 举报人输入全名作为电子签名。
}

// 下载文件名和链接里都带 generation id，举报人粘贴文件名或链接即可定位
const GENERATION_ID = /gen_[A-Za-z0-9_-]{16}/
// 公开分享链接 /v/<shareId>（可带语言前缀）：按 share_id 反查 generation
const SHARE_LINK = /\/v\/([A-Za-z0-9_-]{16})(?![A-Za-z0-9_-])/

function field(value: unknown, max: number) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function parseTakedown(body: Partial<TakedownInput>) {
  const name = field(body.name, 200)
  const email = field(body.email, 320)
  const contentRef = field(body.contentRef, 2000)
  const details = field(body.details, 5000)
  const signature = field(body.signature, 200)
  const reason = TAKEDOWN_REASONS.find((r) => r === body.reason)
  if (!name) throw new ApiError(400, 'invalid_report', 'name')
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, 'invalid_email')
  if (contentRef.length < 3) throw new ApiError(400, 'invalid_report', 'contentRef')
  if (!reason) throw new ApiError(400, 'invalid_report', 'reason')
  if (body.attest !== true) throw new ApiError(400, 'invalid_report', 'attest')
  if (!signature) throw new ApiError(400, 'invalid_report', 'signature')
  return { signature, name, email, contentRef, details: details || null, reason, isDepicted: body.isDepicted === true }
}

/** 创建能力完整提供存储与通知，通知发生在数据库提交之后。 */
export interface TakedownCreateDependencies {
  store: TakedownCreateStore
  notify(input: Parameters<typeof notifyTakedownCreated>[1]): Promise<void>
}

/** 保留定位和回执规则；通知失败不声称撤销已提交的举报。 */
export async function createTakedown(
  deps: TakedownCreateDependencies,
  input: ReturnType<typeof parseTakedown>,
  reporter: UserRow | null,
  locale: string | null,
) {
  const id = createId('tdr')
  const now = new Date()
  const dueAt = new Date(now.getTime() + site.takedownSlaHours * 3600_000).toISOString()
  const generationId =
    (input.contentRef.match(GENERATION_ID) ?? input.details?.match(GENERATION_ID))?.[0] ??
    (await generationIdFromShareLink(deps.store, `${input.contentRef}\n${input.details ?? ''}`))
  await deps.store.insert({ id, reporterName: input.name, reporterEmail: input.email, reporterUserId: reporter?.id ?? null,
    contentRef: input.contentRef, generationId, reason: input.reason, details: input.details, isDepicted: input.isDepicted,
    signature: input.signature, dueAt, locale, createdAt: now.toISOString() })
  // 举报表单不需要登录，填的邮箱没人验证过：回执只发给已登录、且填的就是自己账号邮箱的举报人，
  // 否则这张表单能被用来给任意地址发信。编号在提交后的页面上显示，处理结果仍发到填写的邮箱（要等管理员处理）
  const receipt = reporter !== null && reporter.email.toLowerCase() === input.email.toLowerCase()
  await deps.notify({
    id,
    receipt,
    reporter_email: input.email,
    reporter_user_id: reporter?.id ?? null,
    locale,
    reason: input.reason,
    signature: input.signature,
    generation_id: generationId,
    due_at: dueAt,
  })
  return { id, dueAt }
}

/** 保留首个分享链接定位，未匹配时不访问数据库。 */
async function generationIdFromShareLink(store: TakedownCreateStore, text: string) {
  const shareId = text.match(SHARE_LINK)?.[1]
  if (!shareId) return null
  return store.generationIdByShareId(shareId)
}
