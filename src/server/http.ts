import type { Context } from 'hono'
import { outputExpiresAt } from './retention'
import type { HttpAppContext } from './http-context'
import type { GenerationRow, OrderRow, UserRow } from './domain/rows'
import { ApiError } from './util'

export function requireUser<E extends HttpAppContext>(c: Context<E>): UserRow {
  const user = c.get('user')
  if (!user) throw new ApiError(401, 'unauthorized')
  return user
}

export function requireAdmin<E extends HttpAppContext>(c: Context<E>): UserRow {
  const user = requireUser(c)
  if (user.role !== 'admin') throw new ApiError(403, 'forbidden')
  return user
}

export async function readJson<T>(c: Pick<Context, 'req'>): Promise<Partial<T>> {
  try {
    const body = (await c.req.json()) as unknown
    return body && typeof body === 'object' ? (body as Partial<T>) : {}
  } catch {
    throw new ApiError(400, 'invalid_json')
  }
}

export function pageParams<E extends HttpAppContext>(c: Context<E>, pageSize = 50) {
  const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1)
  return { limit: pageSize, offset: (page - 1) * pageSize, page }
}

export function publicGeneration(g: GenerationRow) {
  return {
    id: g.id,
    templateId: g.template_id,
    durationId: g.duration_id,
    durationSeconds: g.duration_seconds,
    creditsCost: g.credits_cost,
    status: g.status,
    errorCode: g.error_code,
    refunded: g.refunded === 1,
    createdAt: g.created_at,
    completedAt: g.completed_at,
    videoUrl: g.status === 'succeeded' && g.output_r2_key ? `/api/generations/${g.id}/video` : null,
    expired: Boolean(g.expired_at),
    removed: Boolean(g.removed_at),
    expiresAt: g.output_r2_key ? outputExpiresAt(g.completed_at) : null,
    shareId: g.share_id,
  }
}

export function publicOrder(o: OrderRow) {
  return {
    id: o.id,
    provider: o.provider,
    packageId: o.package_id,
    credits: o.credits,
    amountCents: o.amount_cents,
    currency: o.currency,
    // 实收（支付商回传，可能与标价币种不同）；pending 订单为 null
    paidAmountCents: o.paid_amount_cents,
    paidCurrency: o.paid_currency,
    status: o.status,
    refundedAmountCents: o.refunded_amount_cents ?? 0,
    refundedCredits: o.refunded_credits ?? 0,
    createdAt: o.created_at,
    paidAt: o.paid_at,
    refundedAt: o.refunded_at,
    subscriptionId: o.subscription_id ?? null,
  }
}

// dev-login / mock 支付只允许本机直连：非生产 + 主机名是回环地址 + 没有经过 Cloudflare 边缘（隧道会带 cf-connecting-ip）
// + 没有经过其他反向代理（ngrok 用 --host-header=rewrite 把 Host 改成 localhost 时，仍会带 x-forwarded-for）。
// 不看 x-forwarded-host：@cloudflare/vite-plugin 在 dev 下会给每个请求补上它
/** 仅普通部署策略与可信连接地址参与开发入口资格，native不读取CF头。 */
export function isLocalDevAccess(
  req: { url: string; header(name: string): string | undefined },
  policy: { production: boolean; clientIp: string | null },
) {
  if (policy.production) return false
  const host = new URL(req.url).hostname.replace(/^\[|\]$/g, '')
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) return false
  if (req.header('x-forwarded-for') || req.header('forwarded')) return false
  return !policy.clientIp || ['127.0.0.1', '::1'].includes(policy.clientIp)
}
