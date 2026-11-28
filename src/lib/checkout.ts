import { useRouterState } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { site } from '#/config/site'
import { api, errorCode } from '#/lib/api'
import { track } from '#/lib/attribution'
import { useLocale, useLocalePath } from '#/lib/i18n'
import { useSession } from '#/lib/session'
import { beginSignIn } from '#/lib/sign-in'

// 价格页和生成器共用的下单逻辑：未登录跳登录，已登录 POST /api/checkout（只传套餐 id 和语言）后跳收银台
export function useCheckout() {
  const locale = useLocale()
  const lp = useLocalePath()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { user, config, loading, status, stale, refreshing, identityEpoch } = useSession()
  const identity = JSON.stringify([user?.id ?? null, identityEpoch])
  const [operation, setOperation] = useState<{ identity: string; pending: string | null; error: string | null }>({ identity, pending: null, error: null })
  // 同一次渲染即隔离旧账号的操作状态；在途响应只能影响发起它的身份。
  const pending = operation.identity === identity ? operation.pending : null
  const error = operation.identity === identity ? operation.error : null
  const active = useRef<{ identity: string; token: object | null }>({ identity, token: null })
  if (active.current.identity !== identity) active.current = { identity, token: null }
  // 后台暂停收款时所有人都看到说明；按钮只对管理员保持可点，便于验证
  const checkoutPaused = !!config?.notice.checkoutPaused
  const paused = checkoutPaused && user?.role !== 'admin'
  const unavailable = loading || status === 'error' || stale || refreshing
  const latest = useRef({ identity, unavailable, paused })
  latest.current = { identity, unavailable, paused }

  async function buy(packageId: string) {
    // 入口也校验，不能只依赖按钮 disabled；同步令牌阻止同一事件轮次重复下单。
    if (latest.current.identity !== identity || latest.current.unavailable || latest.current.paused || active.current.token) return
    if (!user) {
      beginSignIn(config, pathname, lp('/sign-in'))
      return
    }
    const token = {}
    active.current = { identity, token }
    setOperation({ identity, pending: packageId, error: null })
    try {
      const pack = site.packages.find((p) => p.id === packageId) ?? site.plans.find((p) => p.id === packageId)
      if (pack) {
        track('begin_checkout', {
          value: pack.priceCents / 100,
          currency: pack.currency,
          items: [{ item_id: pack.id, item_name: pack.id, quantity: 1 }],
        })
      }
      const data = await api<{ orderId: string; url: string }>('/api/checkout', { json: { packageId, locale } })
      // 登出、切换账号或会话故障后，迟到收银台响应不能带着旧身份跳转。
      if (active.current.token === token && latest.current.identity === identity && !latest.current.unavailable && !latest.current.paused) {
        location.href = data.url
      }
    } catch (err) {
      console.error('checkout failed', err)
      if (active.current.token === token && latest.current.identity === identity) {
        setOperation({ identity, pending: null, error: errorCode(err) })
      }
    } finally {
      if (active.current.token === token && latest.current.identity === identity) {
        active.current.token = null
        setOperation((current) => current.identity === identity ? { ...current, pending: null } : current)
      }
    }
  }

  return { buy, pending, error, checkoutPaused, paused, loading, unavailable }
}
