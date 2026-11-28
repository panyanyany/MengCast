import { useCallback, useRef } from 'react'
import { Outlet, createFileRoute, useRouterState } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { LocalLink, Spinner } from '#/components/ui'
import { getContent, localeFromParam, stripLocale, useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { homeActionHref } from '#/lib/site-links'
import { useSession } from '#/lib/session'
import { SignInLink } from '#/lib/sign-in'
import { DashboardIdentity } from '#/lib/dashboard-identity'

export const Route = createFileRoute('/{-$locale}/dashboard')({
  head: ({ params }) => ({
    meta: [{ title: getContent(localeFromParam(params.locale)).meta.dashboardTitle }, { name: 'robots', content: 'noindex' }],
  }),
  component: DashboardLayout,
})

function DashboardLayout() {
  const c = useContent()
  const d = c.dashboard
  const lp = useLocalePath()
  const locale = useLocale()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { user, config, status, refresh, identityEpoch } = useSession()
  const identity = JSON.stringify([user?.id ?? null, identityEpoch])
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  const isCurrent = useCallback(() => currentIdentity.current === identity, [identity])

  if (status === 'loading') {
    return (
      <div className="grid place-items-center py-32">
        <Spinner className="size-6" />
      </div>
    )
  }
  if (status === 'error') {
    return <div role="alert" data-testid="dashboard-session-failure" className="container-page max-w-md py-24 text-center">
      <p>{c.common.loadFailed}</p>
      <button type="button" className="btn-primary mt-6"
        onClick={() => { void refresh().catch((error) => console.error('dashboard session retry failed', error)) }}>{c.common.retry}</button>
    </div>
  }
  if (status === 'anonymous') {
    return (
      <div className="container-page max-w-md py-24 text-center">
        <p className="text-muted">{c.common.signInRequired}</p>
        <SignInLink config={config} redirect={pathname} signInPath={lp('/sign-in')} className="btn-primary mt-6">
          {c.nav.signIn}
        </SignInLink>
      </div>
    )
  }

  if (!user) return null
  // 账户入口使用本站工具目标；未启用的目标不显示成无法操作的按钮。
  const homeAction = homeActionHref(c, locale)
  const current = stripLocale(pathname)
  const tabs = [
    { to: '/dashboard', label: d.tabs.videos },
    { to: '/dashboard/billing', label: d.tabs.billing },
    { to: '/dashboard/settings', label: d.tabs.settings },
  ]
  return (
    <div className="container-page py-12">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl">{d.title}</h1>
          <p className="mt-1 text-sm text-muted">{user.email}</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="chip font-semibold" data-testid="dashboard-credits">
            {c.nav.credits(user.credits)}
          </span>
          <LocalLink to="/pricing" className="btn-ghost px-4 py-2">
            {d.buyCredits}
          </LocalLink>
          {homeAction !== undefined ? <a href={homeAction} className="btn-primary px-4 py-2">
            <Plus className="size-4" /> {d.newVideo}
          </a> : null}
        </div>
      </div>
      <nav className="mt-8 flex gap-6 border-b border-line">
        {tabs.map((tab) => {
          const path = current.replace(/\/$/, '')
          // 订单详情归在“账单”标签下
          const active = path === tab.to || (tab.to === '/dashboard/billing' && path.startsWith('/dashboard/orders/'))
          return (
            <LocalLink
              key={tab.to}
              to={tab.to}
              className={`-mb-px border-b-2 pb-3 text-sm font-medium ${active ? 'border-fg text-fg' : 'border-transparent text-muted hover:text-fg'}`}
            >
              {tab.label}
            </LocalLink>
          )
        })}
      </nav>
      <div className="py-8" key={identity}>
        <DashboardIdentity.Provider value={isCurrent}><Outlet /></DashboardIdentity.Provider>
      </div>
    </div>
  )
}
