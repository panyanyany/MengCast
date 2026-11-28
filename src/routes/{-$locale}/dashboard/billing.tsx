import { createFileRoute } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { OrderStatusPill } from '#/components/order-status'
import { ErrorText, LocalLink, Spinner, StatusPill, formatDate } from '#/components/ui'
import { formatPrice } from '#/config/site'
import { api, errorCode, type ExpiringCredits, type LedgerEntry, type Order, type Subscription } from '#/lib/api'
import { useContent, useLocale } from '#/lib/i18n'
import { useRemoteData } from '#/lib/remote-data'
import { useSession } from '#/lib/session'
import { useDashboardIdentity } from '#/lib/dashboard-identity'

export const Route = createFileRoute('/{-$locale}/dashboard/billing')({
  component: BillingPage,
})

// 与服务端 /api/orders、/api/credits/ledger 的默认页大小一致：满一页才可能还有下一页
const PAGE_SIZE = 50

// 分页列表：首屏加载第 1 页，“加载更多”逐页追加
function usePagedList<T>(path: string, key: 'orders' | 'entries') {
  const isCurrent = useDashboardIdentity()
  const session = useSession()
  const cursor = useRef({ page: 0, items: [] as T[], request: 0 })
  const remote = useRemoteData(path, async () => {
    const previous = cursor.current
    const request = ++cursor.current.request
    const next = previous.page + 1
    const data = await api<Record<string, T[]>>(`${path}?page=${next}`)
    const rows = data[key]!
    const items = next === 1 ? rows : [...previous.items, ...rows]
    // 仅成功页推进游标；失败重试同一页，旧响应不能回退游标或跨账号追加。
    if (isCurrent() && cursor.current.request === request) cursor.current = { page: next, items, request }
    return { items, hasMore: rows.length === PAGE_SIZE }
  })
  return { items: remote.data?.items ?? null, error: remote.error, stale: remote.stale,
    loading: remote.refreshing, blocked: session.loading || session.stale || session.refreshing || remote.stale,
    hasMore: remote.data?.hasMore ?? false, loadMore: remote.refresh, retry: remote.refresh }
}

// 故障说明保留已加载内容，首次错误不会伪装成空账单。
function BillingFailure({ error, stale, retry, loading }: { error: unknown; stale: boolean; retry: () => Promise<void>; loading: boolean }) {
  const c = useContent()
  const session = useSession()
  if (!error) return null
  return <div role="alert" data-testid="billing-failure" className="space-y-2 rounded-lg bg-bg-soft p-4 text-sm lg:col-span-2">
    <p>{stale ? c.common.refreshFailed : c.common.loadFailed}</p>
    {stale ? <p>{c.common.staleData}</p> : null}
    <ErrorText code={errorCode(error)} />
    <button type="button" className="underline" disabled={loading || session.loading || session.stale || session.refreshing}
      onClick={() => { void retry().catch((failure) => console.error('billing retry failed', failure)) }}>{c.common.retry}</button>
  </div>
}

function BillingPage() {
  const c = useContent()
  const b = c.billing
  const locale = useLocale()
  const orders = usePagedList<Order>('/api/orders', 'orders')
  const ledger = usePagedList<LedgerEntry>('/api/credits/ledger', 'entries')
  const expiry = useRemoteData('expiring-credits', async () =>
    (await api<{ expiring: ExpiringCredits[] }>('/api/credits/expiring')).expiring)
  const expiring = expiry.data ?? []
  const failures = <>
    <BillingFailure error={orders.error} stale={orders.stale} retry={orders.retry} loading={orders.loading} />
    <BillingFailure error={ledger.error} stale={ledger.stale} retry={ledger.retry} loading={ledger.loading} />
    <BillingFailure error={expiry.error} stale={expiry.stale} retry={expiry.refresh} loading={expiry.refreshing} />
  </>
  if (!orders.items || !ledger.items) return <>{failures}{!orders.error && !ledger.error ? <Spinner className="size-5" /> : null}</>

  return (
    <div className="grid gap-10 lg:grid-cols-2">
      {failures}
      <SubscriptionCard />
      {expiring.length ? (
        <div className="card p-4 text-sm lg:col-span-2" data-testid="credits-expiring">
          {expiring.map((row) => (
            <p key={row.expiresAt}>{b.expiring(row.credits, formatDate(row.expiresAt, locale))}</p>
          ))}
          <p className="mt-1 text-muted">{b.expiringHint}</p>
        </div>
      ) : null}
      <section>
        <h2 className="mb-4 font-display text-2xl">{b.orders}</h2>
        {orders.items.length ? (
          <div className="card overflow-x-auto">
            <table className="table-admin" data-testid="orders-table">
              <thead>
                <tr>
                  <th>{b.columns.date}</th>
                  <th>{b.columns.pack}</th>
                  <th>{b.columns.amount}</th>
                  <th>{b.columns.status}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {orders.items.map((o) => (
                  <tr key={o.id}>
                    <td className="whitespace-nowrap">{formatDate(o.createdAt, locale)}</td>
                    <td>
                      {c.pricing.packages[o.packageId]?.name ?? c.pricing.plans[o.packageId]?.name ?? o.packageId}
                      <span className="block text-xs text-muted">{c.nav.credits(o.credits)}</span>
                    </td>
                    <td>
                      {formatPrice(o.paidAmountCents ?? o.amountCents, o.paidCurrency ?? o.currency)}
                      {o.refundedAmountCents > 0 ? (
                        <span className="block text-xs text-muted">
                          {b.refundedLine(formatPrice(o.refundedAmountCents, o.paidCurrency ?? o.currency), o.refundedCredits)}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <OrderStatusPill order={o} />
                    </td>
                    <td className="text-right">
                      <LocalLink to={`/dashboard/orders/${o.id}`} className="text-sm font-medium hover:underline" data-testid={`order-details-${o.id}`}>
                        {b.details}
                      </LocalLink>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-muted">{b.noOrders}</p>
        )}
        <LoadMore list={orders} label={b.loadMore} testId="orders-load-more" />
      </section>
      <section>
        <h2 className="mb-4 font-display text-2xl">{b.ledger}</h2>
        {ledger.items.length ? (
          <div className="card overflow-x-auto">
            <table className="table-admin" data-testid="ledger-table">
              <thead>
                <tr>
                  <th>{b.columns.date}</th>
                  <th>{b.columns.reason}</th>
                  <th className="text-right">{b.columns.change}</th>
                </tr>
              </thead>
              <tbody>
                {ledger.items.map((entry) => (
                  <tr key={entry.id}>
                    <td className="whitespace-nowrap">{formatDate(entry.created_at, locale)}</td>
                    <td>{b.reasons[entry.reason] ?? entry.reason}</td>
                    <td className={`text-right font-mono ${entry.delta > 0 ? 'text-emerald-700 dark:text-emerald-400' : ''}`}>
                      {entry.delta > 0 ? `+${entry.delta}` : entry.delta}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-muted">{b.noLedger}</p>
        )}
        <LoadMore list={ledger} label={b.loadMore} testId="ledger-load-more" />
      </section>
    </div>
  )
}

type SubscriptionState = { subscription: Subscription | null; canResume: boolean; canPortal: boolean }

// 订阅卡片：没有订阅时不显示。取消续费在本站完成；恢复要看支付商是否允许商户操作，不允许的引导去客户门户
function SubscriptionCard() {
  const c = useContent()
  const s = c.billing.subscription
  const locale = useLocale()
  const session = useSession()
  const isCurrent = useDashboardIdentity()
  const remote = useRemoteData('subscription', () => api<SubscriptionState>('/api/subscription'))
  const state = remote.data
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const blocked = session.loading || session.stale || session.refreshing || remote.stale || remote.refreshing || remote.status === 'error'
  const availability = useRef(blocked)
  availability.current = blocked
  const sub = state?.subscription
  const failure = <BillingFailure error={remote.error} stale={remote.stale} retry={remote.refresh} loading={remote.refreshing} />
  if (!state || !sub) return failure

  async function run(action: 'cancel' | 'resume' | 'portal') {
    if (!isCurrent() || availability.current || pending !== null) return
    if (action === 'cancel' && !confirm(s.confirmCancel)) return
    setError(null)
    setPending(action)
    try {
      if (action === 'portal') {
        const data = await api<{ url: string }>('/api/subscription/portal', { json: { locale } })
        if (isCurrent() && !availability.current) location.href = data.url
      } else {
        await api<{ subscription: Subscription }>(`/api/subscription/${action}`, { json: {} })
        if (isCurrent() && !availability.current) await remote.refresh()
      }
    } catch (err) {
      console.error('subscription action failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      if (isCurrent()) setPending(null)
    }
  }

  const plan = c.pricing.plans[sub.planId]?.name ?? sub.planId
  const price = formatPrice(sub.amountCents, sub.currency)
  const ended = sub.status === 'canceled' || sub.status === 'expired'
  const periodEnd = sub.currentPeriodEnd ? formatDate(sub.currentPeriodEnd, locale) : null
  const tone = sub.status === 'active' ? (sub.cancelAtPeriodEnd ? 'warn' : 'ok') : sub.status === 'past_due' ? 'bad' : 'muted'
  const button = (action: 'cancel' | 'resume' | 'portal', label: string, primary = false) => (
    <button
      type="button"
      className={`${primary ? 'btn-primary' : 'btn-ghost'} px-4 py-2 text-sm`}
      disabled={pending !== null || blocked}
      onClick={() => run(action)}
      data-testid={`subscription-${action}`}
    >
      {pending === action ? <Spinner className="size-4" /> : label}
    </button>
  )

  return (
    <section className="card p-6 lg:col-span-2" data-testid="subscription-card" data-status={sub.status}>
      {failure}
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-display text-2xl">{s.title}</h2>
        <StatusPill tone={tone}>{s.status[sub.status] ?? sub.status}</StatusPill>
      </div>
      <p className="mt-2 font-semibold">
        {plan} · {price} {sub.interval === 'year' ? c.pricing.perYear : c.pricing.perMonth}
      </p>
      <p className="text-sm text-muted">{s.monthlyCredits(sub.creditsPerMonth)}</p>
      <div className="mt-3 space-y-1 text-sm">
        {ended ? (
          <p>{s.ended(formatDate(sub.endedAt ?? sub.currentPeriodEnd ?? sub.createdAt, locale))}</p>
        ) : sub.cancelAtPeriodEnd ? (
          periodEnd ? <p data-testid="subscription-ends">{s.endsOn(periodEnd)}</p> : null
        ) : periodEnd && sub.status !== 'past_due' ? (
          <p data-testid="subscription-renews">{s.renewsOn(periodEnd, price)}</p>
        ) : null}
        {!ended && sub.nextGrantAt ? <p className="text-muted">{s.nextGrant(formatDate(sub.nextGrantAt, locale))}</p> : null}
        {sub.status === 'past_due' ? (
          <p className="text-red-700 dark:text-red-400" data-testid="subscription-past-due">
            {s.pastDue}
          </p>
        ) : null}
        {!ended && sub.cancelAtPeriodEnd && !state.canResume && state.canPortal ? <p className="text-muted">{s.resumeInPortal}</p> : null}
      </div>
      <div className="mt-4 flex flex-wrap gap-3">
        {ended ? (
          <LocalLink to="/pricing" className="btn-primary px-4 py-2 text-sm">
            {s.seePlans}
          </LocalLink>
        ) : (
          <>
            {sub.cancelAtPeriodEnd ? (state.canResume ? button('resume', s.resume, true) : null) : button('cancel', s.cancel)}
            {state.canPortal ? button('portal', s.portal, sub.status === 'past_due') : null}
          </>
        )}
      </div>
      <ErrorText code={error} />
    </section>
  )
}

function LoadMore({ list, label, testId }: { list: { hasMore: boolean; loading: boolean; blocked: boolean; loadMore: () => Promise<void> }; label: string; testId: string }) {
  if (!list.hasMore) return null
  return (
    <div className="mt-4 text-center">
      <button type="button" className="btn-ghost px-4 py-2 text-sm" disabled={list.loading || list.blocked} onClick={() => { void list.loadMore().catch((error) => console.error('billing page load failed', error)) }} data-testid={testId}>
        {list.loading ? <Spinner className="size-4" /> : label}
      </button>
    </div>
  )
}
