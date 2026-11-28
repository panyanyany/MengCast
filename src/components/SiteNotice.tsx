import { useContent, useLocale } from '#/lib/i18n'
import { useSession } from '#/lib/session'
import { errorCode } from '#/lib/api'
import { ErrorText } from './ui'

// 维护提示与全站公告：来自后台运营参数（/api/me 下发），只在浏览器端出现，不影响 SSR 和 SEO
export function SiteNotice() {
  const { config, status, stale, error, refreshing, refresh } = useSession()
  const c = useContent()
  const locale = useLocale()
  const notice = config?.notice
  const announcement = notice?.announcement[locale]
  const failed = status === 'error' || stale
  if (!failed && !notice?.maintenance && !announcement) return null
  return (
    <div className="border-b border-line text-sm">
      {failed ? (
        <div role="alert" data-testid="session-failure" className="bg-amber-100 px-4 py-3 text-center text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
          <p>{stale ? c.common.refreshFailed : c.common.loadFailed}</p>
          {stale ? <p>{c.common.staleData}</p> : null}
          <p>{c.common.submitPaused}</p>
          <ErrorText code={errorCode(error)} />
          <button type="button" className="mt-2 underline disabled:opacity-50" disabled={refreshing}
            onClick={() => { void refresh().catch((failure) => console.error('session retry failed', failure)) }}>
            {refreshing ? c.common.loading : c.common.retry}
          </button>
        </div>
      ) : null}
      {notice?.maintenance ? (
        <p role="status" data-testid="maintenance-notice" className="bg-amber-100 px-4 py-2 text-center text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
          {c.common.maintenance}
        </p>
      ) : null}
      {announcement ? (
        <p data-testid="site-announcement" className="bg-bg-soft px-4 py-2 text-center text-fg">
          {announcement}
        </p>
      ) : null}
    </div>
  )
}
