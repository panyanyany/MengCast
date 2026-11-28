import type { ReactNode } from 'react'
import { siteUi } from '#/content/site-ui'
import { hasBackend } from '#/lib/application-mode'
import { Footer, SupportButton } from './Footer'
import { Nav } from './Nav'
import { SiteNotice } from './SiteNotice'

/** 公开页面共用站点外壳；状态提示独立于站点定制，静态模式不读取会话。 */
export function SiteFrame({ children, useTemplate = false }: { children: ReactNode; useTemplate?: boolean }) {
  const SiteNav = useTemplate ? Nav : siteUi.Nav ?? Nav
  const SiteFooter = useTemplate ? Footer : siteUi.Footer ?? Footer
  return (
    <>
      {hasBackend() ? <SiteNotice /> : null}
      <SiteNav />
      <main className="min-h-[60vh]">{children}</main>
      <SiteFooter />
      {hasBackend() ? <SupportButton /> : null}
    </>
  )
}
