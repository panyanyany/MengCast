import { useState } from 'react'
import { CookieSettingsButton } from '../../src/components/Footer'
import { AccountButton, LanguageLinks, LanguageSwitcher, ThemeToggle } from '../../src/components/Nav'
import { hasBackend } from '../../src/lib/application-mode'
import { CONSENT_REQUIRED } from '../../src/lib/consent'
import { useContent, useLocale } from '../../src/lib/i18n'
import { availableSiteLinks, siteLinkHref } from '../../src/lib/site-links'
import './site-tool.css'

/** 只验证浏览器交互的接入：文件名留在组件状态，不实现或声称实现压缩。 */
export function ToolHome() {
  const c = useContent()
  const [filename, setFilename] = useState('')
  return (
    <section id="local-tool" className="site-tool-example">
      <h1>{c.hero.title}</h1>
      <p>{c.hero.subtitle}</p>
      <label>{c.generator.dropTitle}<input type="file" accept="image/*" onChange={event => setFilename(event.target.files?.[0]?.name ?? '')} /></label>
      <output aria-live="polite">{filename}</output>
    </section>
  )
}

/** 定制导航复用模板控件；静态模式不读取账户会话。 */
function ToolNav() {
  const c = useContent()
  const locale = useLocale()
  return (
    <header data-tool-nav="true">
      <nav>{availableSiteLinks(c.navigationLinks ?? [], locale).map(link => <a key={link.href} href={link.href}>{link.label}</a>)}</nav>
      <LanguageSwitcher /><ThemeToggle />
      {hasBackend() ? <AccountButton /> : null}
    </header>
  )
}

/** 站点替换页脚时仍保留法务、语言及按统计配置启用的 Cookie 设置。 */
function ToolFooter() {
  const c = useContent()
  const locale = useLocale()
  const links = availableSiteLinks(c.footerLinks ?? [], locale)
  return (
    <footer data-tool-footer="true">
      {links.map(link => <a key={link.href} href={link.href}>{link.label}</a>)}
      <a href={siteLinkHref('/privacy-policy', locale)}>{c.footer.privacy}</a>
      <a href={siteLinkHref('/terms-of-service', locale)}>{c.footer.terms}</a>
      <LanguageLinks />
      {CONSENT_REQUIRED ? <CookieSettingsButton /> : null}
    </footer>
  )
}

export const toolSiteUi = { Home: ToolHome, Nav: ToolNav, Footer: ToolFooter }
