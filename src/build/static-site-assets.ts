import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { DEFAULT_LOCALE, LOCALES, localePath, site } from '../config/site'
import { renderSitemap } from '../shared/sitemap'
import { pagesForMode } from '../config/pages'
import { en } from '../content/en'
import { zh } from '../content/zh'
import { publicOrigin } from '../shared/urls'
import { umamiScriptOrigin } from './static-csp'

/** HTML与XML文本统一转义，站点文案不能破坏404正文或SEO标记。 */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** 不虚构可用后端；辅助文件与预渲染使用同一页面配置。 */
export async function writeStaticSiteAssets(directory: string, siteUrl: string) {
  const origin = publicOrigin(siteUrl), pages = pagesForMode('static')
  const { umamiScriptUrl, umamiWebsiteId } = site.analytics
  if (umamiScriptUrl) umamiScriptOrigin(umamiScriptUrl)
  if (Boolean(umamiScriptUrl) !== Boolean(umamiWebsiteId)) {
    throw new Error('Static Umami requires both analytics.umamiScriptUrl and analytics.umamiWebsiteId')
  }
  const url = (path: string) => `${origin}${path}`
  const copy = [en(site), zh(site)]
  const notFound = `<!doctype html><html lang="${DEFAULT_LOCALE}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeText(copy[0]!.common.notFoundTitle)}</title></head><body>${copy.map((content, index) => `<section lang="${LOCALES[index]}"><h1>${escapeText(content.common.notFoundTitle)}</h1><p>${escapeText(content.common.notFoundBody)}</p><a href="${localePath(LOCALES[index]!, '/')}">${escapeText(content.common.home)}</a></section>`).join('')}</body></html>\n`
  const sitemap = renderSitemap(pages.filter(page => page.sitemap), url)
  const english = copy[0]!
  const llms = [`# ${site.brandName}`, '', `> ${english.whatIs.paragraphs[0]}`, '', '## Pages', '',
    ...pages.filter(page => page.sitemap).map(page => `- ${url(page.path)}`), '', `Contact: ${site.supportEmail}`, ''].join('\n')
  const files: Record<string, string> = {
    '404.html': notFound,
    'health.json': `${JSON.stringify({ ok: true, mode: 'static' })}\n`,
    'robots.txt': `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${url('/sitemap.xml')}\n`,
    'sitemap.xml': sitemap,
    'llms.txt': llms,
  }
  if (site.seo.indexNowKey) {
    if (!/^[A-Za-z0-9-]+$/.test(site.seo.indexNowKey)) throw new Error('Invalid IndexNow key filename')
    files[`${site.seo.indexNowKey}.txt`] = site.seo.indexNowKey
  }
  await Promise.all(Object.entries(files).map(([name, value]) => writeFile(resolve(directory, name), value)))
}

type HeaderEntry = { path: string; file: string; headers: Record<string, string> }

/** 原生Assets上限：100条规则、每行2000字符；超限必须失败，不能让Wrangler静默丢安全头。 */
export function renderAssetsHeaders(base: string, entries: readonly HeaderEntry[]): string {
  // Assets会合并匹配规则的同名响应头；公共值只发一次，不能靠逐页重复覆盖。
  const globalHeaders = new Map<string, string>()
  let global = false
  for (const line of base.split('\n')) {
    const text = line.trim()
    if (text.startsWith('/')) global = text === '/*'
    else if (global && text && !text.startsWith('#')) {
      const colon = text.indexOf(':')
      if (colon > 0) globalHeaders.set(text.slice(0, colon).toLowerCase(), text.slice(colon + 1).trim())
    }
  }
  let rules = base.split('\n').filter(line => /^\//.test(line.trim())).length
  let output = `${base.trimEnd()}\n`
  for (const entry of entries) {
    const aliases = new Set([entry.path, ...(entry.path === '/' || entry.path.endsWith('.html') ? [] : [`${entry.path}/`]), `/${entry.file}`])
    for (const path of aliases) {
      if (++rules > 100) throw new Error(`Workers _headers exceeds 100 rules at ${entry.path}`)
      output += `\n${path}\n`
      for (const [name, value] of Object.entries(entry.headers)) {
        if (globalHeaders.get(name.toLowerCase()) === value) continue
        const line = `  ${name}: ${value}`
        if (line.length > 2000) throw new Error(`Workers _headers line exceeds 2000 characters at ${entry.path}: ${name}`)
        output += `${line}\n`
      }
    }
  }
  for (const line of output.split('\n')) {
    if (line.length > 2000) throw new Error('Workers _headers base line exceeds 2000 characters')
  }
  return output
}

/** 输出在Vite收尾阶段覆盖复制进产物的共用_headers，源文件不被修改。 */
export async function writeAssetsHeaders(directory: string, entries: readonly HeaderEntry[]) {
  const filename = resolve(directory, '_headers')
  const base = await readFile(filename, 'utf8')
  await writeFile(filename, renderAssetsHeaders(base, entries))
}
