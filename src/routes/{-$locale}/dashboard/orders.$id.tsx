import { createFileRoute } from '@tanstack/react-router'
import { ArrowLeft, Printer } from 'lucide-react'
import { OrderStatusPill } from '#/components/order-status'
import { ErrorText, LocalLink, Spinner, formatDate } from '#/components/ui'
import { formatPrice } from '#/config/site'
import { api, errorCode, type Order } from '#/lib/api'
import { useContent, useLocale } from '#/lib/i18n'
import { useRemoteData } from '#/lib/remote-data'
import { useSession } from '#/lib/session'
import { useDashboardIdentity } from '#/lib/dashboard-identity'

export const Route = createFileRoute('/{-$locale}/dashboard/orders/$id')({
  component: OrderDetailPage,
})

// 用户自己的订单凭证：只能看到自己的订单（他人订单接口返回 404）。
// 税务发票由支付商（Merchant of Record）出具并发邮件，这里只做站内凭证，可直接打印
function OrderDetailPage() {
  const { id } = Route.useParams()
  const c = useContent()
  const b = c.billing
  const t = b.order
  const locale = useLocale()
  const session = useSession()
  const isCurrent = useDashboardIdentity()
  // 订单号属于资源身份；切换订单或账号时立即使用新空快照，迟到响应只更新旧实例。
  const remote = useRemoteData(`order:${id}`, () => api<{ order: Order }>(`/api/orders/${encodeURIComponent(id)}`))
  const order = remote.data?.order
  const paused = session.status !== 'authenticated' || session.stale || session.refreshing
  const unavailable = paused || remote.refreshing

  // 失败保留原始错误交给边界记录；重试成功前保留已有凭证和过期提示。
  function refreshOrder() {
    if (!isCurrent() || unavailable) return
    void remote.refresh().catch((failure) => console.error('order detail refresh failed', failure))
  }
  const failure = remote.error ? (
    <div role="alert" className="space-y-2" data-testid="order-detail-error">
      <p>{remote.stale ? c.common.refreshFailed : c.common.loadFailed}</p>
      {remote.stale ? <p>{c.common.staleData}</p> : null}
      <ErrorText code={errorCode(remote.error)} />
      <button type="button" className="btn-ghost" disabled={unavailable} onClick={refreshOrder}>{c.common.retry}</button>
    </div>
  ) : null

  const back = (
    <LocalLink to="/dashboard/billing" className="btn-ghost px-3 py-1.5 text-sm print:hidden">
      <ArrowLeft className="size-4" /> {t.back}
    </LocalLink>
  )
  if (!order) return failure ? <div className="space-y-4">{failure}{back}</div> : <Spinner className="size-5" />

  const currency = order.paidCurrency ?? order.currency
  const paid = order.status === 'paid' || order.status === 'refunded'
  const rows: [string, React.ReactNode][] = [
    [t.orderId, <span className="font-mono text-xs" data-testid="order-detail-id">{order.id}</span>],
    [t.status, <OrderStatusPill order={order} />],
    [t.pack, `${c.pricing.packages[order.packageId]?.name ?? order.packageId} · ${c.nav.credits(order.credits)}`],
    [t.price, formatPrice(order.amountCents, order.currency)],
    [t.amountPaid, paid ? <span data-testid="order-detail-paid">{formatPrice(order.paidAmountCents ?? order.amountCents, currency)}</span> : '—'],
    [t.created, formatDate(order.createdAt, locale)],
    [t.paidAt, formatDate(order.paidAt, locale)],
    [t.provider, t.providers[order.provider] ?? order.provider],
  ]
  if (order.refundedAmountCents > 0)
    rows.push(
      [t.refunded, <span data-testid="order-detail-refunded">{b.refundedLine(formatPrice(order.refundedAmountCents, currency), order.refundedCredits)}</span>],
      [t.refundedAt, formatDate(order.refundedAt, locale)],
    )

  return (
    <div className="max-w-2xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-display text-2xl">{t.title}</h2>
        <div className="flex gap-2 print:hidden">
          {back}
          <button type="button" className="btn-ghost px-3 py-1.5 text-sm" disabled={unavailable} onClick={refreshOrder} data-testid="order-detail-refresh">
            {c.common.retry}
          </button>
          <button type="button" className="btn-ghost px-3 py-1.5 text-sm" disabled={unavailable || remote.stale}
            onClick={() => { if (isCurrent() && !unavailable && !remote.stale) window.print() }}>
            <Printer className="size-4" /> {t.print}
          </button>
        </div>
      </div>
      {failure}
      <div className="card p-6" data-testid="order-detail">
        <dl className="grid grid-cols-[minmax(120px,auto)_1fr] gap-x-6 gap-y-3 text-sm">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="text-sm text-muted">{order.provider === 'mock' ? t.mockNote : paid ? t.invoiceNote : t.unpaidNote}</p>
      <LocalLink to="/contact" className="text-sm font-medium hover:underline print:hidden">
        {t.contact}
      </LocalLink>
    </div>
  )
}
