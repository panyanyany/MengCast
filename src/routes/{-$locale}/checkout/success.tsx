import { createFileRoute } from '@tanstack/react-router'
import { CircleCheck, CircleX } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ErrorText, LocalLink, Spinner } from '#/components/ui'
import { api, errorCode, type Order } from '#/lib/api'
import { trackPurchaseOnce } from '#/lib/attribution'
import { getContent, localeFromParam, useContent, useLocale } from '#/lib/i18n'
import { useSession } from '#/lib/session'
import { homeActionHref } from '#/lib/site-links'

type Search = { order?: string }

const POLL_MS = 2000
const SLOW_AFTER_MS = 30_000
const STOP_AFTER_MS = 5 * 60_000
// 等这么久仍未到账时，请服务端向支付商查一次单（webhook 丢失或延迟）
const RECONCILE_AT_MS = [15_000, 60_000]

export const Route = createFileRoute('/{-$locale}/checkout/success')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    order: typeof search.order === 'string' ? search.order : undefined,
  }),
  head: ({ params }) => ({
    meta: [{ title: getContent(localeFromParam(params.locale)).checkout.pendingTitle }, { name: 'robots', content: 'noindex' }],
  }),
  component: CheckoutSuccessPage,
})

// 订单和身份在本次渲染即换空实例；旧请求在副作用前检查共享scope。
function CheckoutSuccessPage() {
  const { order: orderId } = Route.useSearch()
  const { user, identityEpoch } = useSession()
  const scope = JSON.stringify([user?.id ?? null, identityEpoch, orderId ?? null])
  const latest = useRef(scope)
  latest.current = scope
  const isCurrent = useCallback(() => latest.current === scope, [scope])
  return <CheckoutOrder key={scope} orderId={orderId} isCurrent={isCurrent} />
}

function CheckoutOrder({ orderId, isCurrent }: { orderId?: string; isCurrent: () => boolean }) {
  const c = useContent()
  const t = c.checkout
  const locale = useLocale()
  // 付款后的行动入口与文章等页面共用站点目标，不假设工具一定有视频生成区块。
  const actionHref = homeActionHref(c, locale)
  const { user, status, stale, refreshing, error: sessionError, refresh } = useSession()
  const unavailable = status !== 'authenticated' || stale || refreshing
  const availability = useRef(unavailable)
  availability.current = unavailable
  const [retry, setRetry] = useState(0)
  const [order, setOrder] = useState<Order | null>(null)
  const [slow, setSlow] = useState(false)
  const [error, setError] = useState<{ cause: unknown } | null>(null)
  const terminal = !!order && order.status !== 'pending'

  // 每轮独占timer，保持查单节奏；会话故障暂停后只能在身份恢复时继续。
  useEffect(() => {
    if (!orderId || unavailable || terminal) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let reconciles = 0
    const startedAt = Date.now()
    const path = `/api/orders/${encodeURIComponent(orderId)}`
    const current = () => !stopped && isCurrent() && !availability.current
    async function poll() {
      try {
        if (!current()) return
        const due = reconciles < RECONCILE_AT_MS.length && Date.now() - startedAt >= RECONCILE_AT_MS[reconciles]
        let data: { order: Order }
        if (due) {
          reconciles++
          try { data = await api<{ order: Order }>(`${path}/reconcile`, { method: 'POST' }) }
          catch (failure) {
            console.error('checkout reconcile failed', failure)
            if (!current()) return
            data = await api<{ order: Order }>(path)
          }
        } else data = await api<{ order: Order }>(path)
        if (!current()) return
        setOrder(data.order)
        setError(null)
        if (data.order.status !== 'pending') {
          if (data.order.status === 'paid') trackPurchaseOnce(data.order)
          // 可信订单先呈现；余额刷新失败由会话横幅负责，不能覆盖付款事实。
          await refresh().catch(failure => console.error('checkout balance refresh failed', failure))
          return
        }
      } catch (failure) {
        console.error('checkout order load failed', failure)
        if (current()) setError({ cause: failure })
        return
      }
      if (!current()) return
      const elapsed = Date.now() - startedAt
      if (elapsed > SLOW_AFTER_MS) setSlow(true)
      if (elapsed < STOP_AFTER_MS) timer = setTimeout(poll, POLL_MS)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [orderId, unavailable, terminal, retry, isCurrent, refresh])

  // 只允许当前且已恢复的身份开启新一轮，不并发发起重试。
  function retryOrder() {
    if (availability.current || !isCurrent()) return
    setError(null)
    setSlow(false)
    setRetry(value => value + 1)
  }

  const paid = order?.status === 'paid'
  const failed = order && (order.status === 'failed' || order.status === 'canceled')

  return (
    <div className="container-page grid max-w-lg place-items-center py-24">
      <div className="card w-full space-y-5 p-8 text-center" data-testid="checkout-result" data-status={order?.status ?? 'loading'}>
        {/* 未登录不会发起轮询，必须落到下面的登录提示，否则一直转圈（会话过期、换域名回跳时会遇到） */}
        {status === 'error' ? (
          <div role="alert" data-testid="checkout-session-failure">
            <p>{c.common.loadFailed}</p>
            <ErrorText code={errorCode(sessionError)} />
            <button type="button" className="mt-2 underline" disabled={refreshing}
              onClick={() => { void refresh().catch(failure => console.error('checkout session retry failed', failure)) }}>
              {refreshing ? c.common.loading : c.common.retry}
            </button>
          </div>
        ) : status === 'loading' || (user && !order && !error) ? (
          <>
            <Spinner className="mx-auto size-8" />
            <h1 className="font-display text-3xl">{t.pendingTitle}</h1>
            <p className="text-sm text-muted">{t.pendingBody}</p>
          </>
        ) : !user ? (
          <p className="text-muted">{c.common.signInRequired}</p>
        ) : error ? (
          <div role="alert" data-testid="checkout-order-failure">
            <p>{order ? c.common.refreshFailed : c.common.loadFailed}</p>
            {order ? <p>{c.common.staleData}</p> : null}
            <ErrorText code={errorCode(error.cause)} />
            <button type="button" className="mt-2 underline" disabled={unavailable} onClick={retryOrder}>{c.common.retry}</button>
          </div>
        ) : paid ? (
          <>
            <CircleCheck className="mx-auto size-12 text-emerald-600" />
            <h1 className="font-display text-3xl">{t.successTitle}</h1>
            <p className="text-muted">{t.added(order.credits)}</p>
            {actionHref ? <a href={actionHref} className="btn-primary">
              {t.start}
            </a> : null}
          </>
        ) : failed ? (
          <>
            <CircleX className="mx-auto size-12 text-red-600" />
            <h1 className="font-display text-3xl">{t.failedTitle}</h1>
            <p className="text-muted">{t.failedBody}</p>
            <LocalLink to="/pricing" className="btn-primary">
              {t.backToPricing}
            </LocalLink>
          </>
        ) : (
          <>
            <Spinner className="mx-auto size-8" />
            <h1 className="font-display text-3xl">{t.pendingTitle}</h1>
            <p className="text-sm text-muted">{slow ? t.slowBody : t.pendingBody}</p>
          </>
        )}
        {orderId ? (
          <p className="font-mono text-xs text-muted">
            {t.orderId}: {orderId}
          </p>
        ) : null}
      </div>
    </div>
  )
}
