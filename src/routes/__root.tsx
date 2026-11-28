/// <reference types="vite/client" />
import { UMAMI_STRIP_FRAGMENT, umamiStripFragmentScript } from '#/lib/umami-tracker'
import { publicAnalyticsScriptHref } from '#/lib/public-configuration'
import { HeadContent, Outlet, Scripts, createRootRouteWithContext, notFound, useRouter, useRouterState, type ErrorComponentProps } from '@tanstack/react-router'
import { useEffect, useState, type ReactNode } from 'react'
import { ConsentBanner } from '#/components/ConsentBanner'
import { SiteFrame } from '#/components/SiteFrame'
import { LocalLink } from '#/components/ui'
import { site } from '#/config/site'
import { isPageAvailable } from '#/config/pages'
import { applicationMode, hasBackend } from '#/lib/application-mode'
import { THEME_COLOR } from '#/lib/theme'
import { CONSENT_REQUIRED, clarityBootstrapScript, ga4BootstrapScript, googleTagBootstrapScript, validateGoogleAnalytics } from '#/lib/consent'
import { installErrorReporting, reportClientError } from '#/lib/error-report'
import { absoluteUrl, htmlLang, loadContent, localeFromPathname, useContent } from '#/lib/i18n'
import { SessionProvider } from '#/lib/session'
import css from '../styles.css?url'

// 首屏前设置主题，避免闪烁
const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem('theme');if(!t)t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';document.documentElement.dataset.theme=t}catch(e){}})()`

// 通常由框架给 head 脚本带上 CSP nonce；新 Google tag 在根文档显式输出并带 nonce，避免 async 提升打乱同意顺序。
function headScripts() {
  const scripts: Array<Record<string, unknown>> = [{ children: THEME_SCRIPT }]
  validateGoogleAnalytics(site.analytics)
  const { ga4Id, cfBeaconToken, umamiWebsiteId, umamiScriptUrl, clarityId } = site.analytics
  // 旧 GA4 在统计同意生效后加载，含地区默认同意（见 lib/consent.ts）。
  if (clarityId) scripts.push({ children: clarityBootstrapScript(clarityId, site.domain) })
  if (ga4Id) scripts.push({ children: ga4BootstrapScript(ga4Id) })
  if (cfBeaconToken) {
    scripts.push({
      src: 'https://static.cloudflareinsights.com/beacon.min.js',
      defer: true,
      'data-cf-beacon': JSON.stringify({ token: cfBeaconToken }),
    })
  }
  // 纯静态只加载显式公开地址；完整模式保留原代理，不探测后端是否可用。
  if (umamiWebsiteId && (umamiScriptUrl || hasBackend())) {
    // 手机传图链接的临时凭证位于 fragment，页面照常统计。
    scripts.push({ children: umamiStripFragmentScript }, { src: umamiScriptUrl || publicAnalyticsScriptHref(), defer: true,
      'data-website-id': umamiWebsiteId, 'data-exclude-hash': 'true', 'data-before-send': UMAMI_STRIP_FRAGMENT })
  }
  return scripts
}

export const Route = createRootRouteWithContext<{ consentDefault: 'granted' | 'denied' }>()({
  // 当前语言的文案（按语言拆包，见 lib/i18n.ts）；已加载时立即返回
  beforeLoad: async ({ location }) => {
    await loadContent(localeFromPathname(location.pathname))
    // 首访和客户端导航都遵守同一页面范围，不能只隐藏入口。
    if (!isPageAvailable(location.pathname, applicationMode())) throw notFound()
  },
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: site.brandName },
      { name: 'theme-color', content: THEME_COLOR[site.theme] },
      { property: 'og:site_name', content: site.brandName },
      { property: 'og:type', content: 'website' },
      { property: 'og:image', content: absoluteUrl(site.ogImage) },
      { property: 'og:image:width', content: String(site.seo.ogImageSize.width) },
      { property: 'og:image:height', content: String(site.seo.ogImageSize.height) },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:image', content: absoluteUrl(site.ogImage) },
      ...(site.seo.googleVerification ? [{ name: 'google-site-verification', content: site.seo.googleVerification }] : []),
      ...(site.seo.bingVerification ? [{ name: 'msvalidate.01', content: site.seo.bingVerification }] : []),
    ],
    links: [
      { rel: 'stylesheet', href: css },
      { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
    ],
    scripts: headScripts(),
  }),
  shellComponent: RootDocument,
  component: Outlet,
  notFoundComponent: NotFoundPage,
  errorComponent: ErrorPage,
})

function RootDocument({ children }: { children: ReactNode }) {
  const { consentDefault } = Route.useRouteContext()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const nonce = useRouter().options.ssr?.nonce
  // 固定首屏资格；SPA 导航不重新安装标签，后台自动采集由 Google 账号侧配置。
  const [googleTagEnabled] = useState(() => Boolean(site.analytics.googleTagId) && pathname !== '/admin' && !pathname.startsWith('/admin/'))
  useEffect(() => { if (hasBackend()) return installErrorReporting() }, [])
  return (
    <html data-consent-default={consentDefault} data-skin={site.theme} lang={htmlLang(localeFromPathname(pathname))} suppressHydrationWarning>
      <head>
        <HeadContent />
        {googleTagEnabled ? <>
          <script nonce={nonce} dangerouslySetInnerHTML={{ __html: googleTagBootstrapScript() }} />
          {/* 空事件处理器阻止 React 19 提升 async 外链，确保先初始化同意；不参与加载控制。 */}
          <script async src={`https://www.googletagmanager.com/gtm.js?id=${site.analytics.googleTagId}`} nonce={nonce} onLoad={() => {}} />
        </> : null}
      </head>
      <body>
        {hasBackend() ? <SessionProvider>{children}</SessionProvider> : children}
        {CONSENT_REQUIRED ? <ConsentBanner ga4Id={site.analytics.ga4Id} /> : null}
        <Scripts />
      </body>
    </html>
  )
}

function NotFoundPage() {
  const c = useContent()
  return (
    <SiteFrame>
      <div className="container-page max-w-xl py-28 text-center">
        <p className="eyebrow text-muted">404</p>
        <h1 className="mt-3 font-display text-5xl">{c.common.notFoundTitle}</h1>
        <p className="mt-4 text-muted">{c.common.notFoundBody}</p>
        <LocalLink to="/" className="btn-primary mt-8">
          {c.common.home}
        </LocalLink>
      </div>
    </SiteFrame>
  )
}

// 错误详情只写日志（SSR 进 Worker 日志，浏览器里的上报到 /api/client-error 再进 Worker 日志），页面上只展示错误编号，避免泄露内部信息
function ErrorPage({ error, reset }: ErrorComponentProps) {
  const c = useContent()
  const [errorId, setErrorId] = useState<string | null>(null)
  if (import.meta.env.SSR) console.error(error)
  useEffect(() => {
    console.error(error)
    if (hasBackend()) setErrorId(reportClientError(error, 'boundary'))
  }, [error])
  // 错误示范：这里不能再次调用站点定制外壳，否则坏导航会重复抛错，遮住原始故障。
  // 显式错误页面使用模板外壳，原异常仍由上方日志及浏览器上报保留。
  return (
    <SiteFrame useTemplate>
      <div className="container-page max-w-xl py-28 text-center">
        <h1 className="font-display text-4xl">{c.common.errorTitle}</h1>
        <p className="mt-4 text-muted">{c.common.errorBody}</p>
        {errorId ? (
          <p className="mt-2 text-xs text-muted" data-testid="error-id">
            {c.common.errorRef(errorId)}
          </p>
        ) : null}
        <div className="mt-8 flex justify-center gap-3">
          <button type="button" className="btn-primary" onClick={reset}>
            {c.common.retry}
          </button>
          <LocalLink to="/" className="btn-ghost">
            {c.common.home}
          </LocalLink>
        </div>
      </div>
    </SiteFrame>
  )
}
