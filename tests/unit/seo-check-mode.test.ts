import { afterEach, expect, it, vi } from 'vitest'
import { runSeoCheck } from '../../scripts/seo-check.ts'
import { site } from '../../src/config/site'

const origin = `https://${site.domain}`
afterEach(() => vi.unstubAllGlobals())

// 模拟外部站点的HTTP响应；直接执行检查器，锁定两种首页的公开诊断合同。
function serveStaticHome(redirectStatus?: number, jsonLd = '{"@graph":[{"@type":"Organization"},{"@type":"WebSite"}]}') {
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/sitemap.xml') return new Response(`<urlset><url><loc>${origin}/</loc><lastmod>2026-01-01</lastmod></url></urlset>`)
    if (redirectStatus && url.pathname === '/pricing/') return new Response(null, { status: redirectStatus, headers: { Location: '/pricing?utm_source=seo-check' } })
    if (url.pathname === '/') return new Response(`<html><head>${jsonLd ? `<script type="application/ld+json">${jsonLd}</script>` : ''}</head><body><h1>Static home</h1></body></html>`)
    return new Response('', { status: 404 })
  })
}

it('静态首页不误报完整应用的报价和FAQ缺失', async () => {
  serveStaticHome()
  const result = await runSeoCheck()
  expect(result.findings.filter(finding => finding.check.startsWith('缺少 JSON-LD'))).toEqual([])
})

it('显式完整模式继续报告缺失的软件和FAQ结构化数据', async () => {
  serveStaticHome()
  const result = await runSeoCheck({ full: true })
  expect(result.findings.filter(finding => finding.check.startsWith('缺少 JSON-LD')).map(finding => finding.check))
    .toEqual(['缺少 JSON-LD SoftwareApplication', '缺少 JSON-LD FAQPage'])
})

it.each([
  { full: false, jsonLd: '' }, { full: true, jsonLd: '' },
  { full: false, jsonLd: '{"@type":"WebPage"}' }, { full: true, jsonLd: '{"@type":"WebPage"}' },
])('自定义首页允许省略或自选结构化数据，保留通用SEO检查：$full / $jsonLd', async ({ full, jsonLd }) => {
  serveStaticHome(undefined, jsonLd)
  // 错误示范：启用后端不等于首页提供软件报价或FAQ，不能强制补默认视频数据。
  const result = await runSeoCheck({ full, customHome: true })
  expect(result.findings.filter(f => f.check.startsWith('缺少 JSON-LD'))).toEqual([])
  expect(result.customHome).toBe(true)
  expect(result.findings.some(f => f.check === '缺少 <title>' && f.level === 'error')).toBe(true)
})

it('自定义首页仍报告损坏的JSON-LD', async () => {
  serveStaticHome(undefined, '{broken')
  const result = await runSeoCheck({ customHome: true })
  expect(result.findings.some(f => f.check === 'JSON-LD 无法解析' && f.level === 'error')).toBe(true)
})

it('默认视频首页仍要求组织和网站结构化数据', async () => {
  serveStaticHome(undefined, '')
  const result = await runSeoCheck()
  expect(result.findings.filter(f => f.check.startsWith('缺少 JSON-LD')).map(f => f.check))
    .toEqual(['缺少 JSON-LD Organization', '缺少 JSON-LD WebSite'])
})

it('自定义完整首页仍使用完整宿主的301重定向合同', async () => {
  serveStaticHome(307, '{"@type":"WebPage"}')
  const result = await runSeoCheck({ full: true, customHome: true })
  expect(result.findings.some(f => f.check.startsWith('尾斜杠 URL') && f.level === 'error')).toBe(true)
})

it('自定义首页模式不放松文章结构化数据检查', async () => {
  const path = `/${site.articles[0]!.slug}`
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/sitemap.xml') return new Response(`<urlset><url><loc>${origin}${path}</loc></url></urlset>`)
    return new Response('<html><head></head><body><h1>Article</h1></body></html>')
  })
  const result = await runSeoCheck({ customHome: true })
  expect(result.findings.filter(f => f.where === path && f.check.startsWith('缺少 JSON-LD')).map(f => f.check))
    .toEqual(['缺少 JSON-LD Article', '缺少 JSON-LD BreadcrumbList'])
})

// 抓取地址和规范来源可以不同；必须显式声明来源，不能从待检查sitemap推断。
it.each(['/', '/guides'])('覆盖网站来源后从URL提取路径，canonical沿用明确来源：%s', async path => {
  const siteUrl = 'https://preview.example'
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    requests.push(input)
    const url = new URL(input)
    if (url.pathname === '/sitemap.xml') return new Response(`<urlset><url><loc>${siteUrl}${path}</loc><lastmod>2026-01-01</lastmod></url></urlset>`)
    if (url.pathname === path) return new Response(`<html><head><link rel="canonical" href="${siteUrl}${path}"></head><body><h1>Guides</h1></body></html>`)
    return new Response('', { status: 404 })
  })
  const result = await runSeoCheck({ base: 'http://127.0.0.1:8787', siteUrl })
  expect(result.siteUrl).toBe(siteUrl)
  expect(result.pages.map(page => page.path)).toEqual([path])
  expect(requests).toContain(`http://127.0.0.1:8787${path}`)
  expect(result.findings.filter(f => f.check.includes('canonical') || f.check.includes('loc 不在'))).toEqual([])
})

// 错误示范：字符串startsWith会误接受同前缀伪域名；坏URL也不能继续拼接抓取。
it.each([`${origin}.evil/guides`, 'not-a-url', `https://user:pass@${site.domain}/guides`])('拒绝错误sitemap来源且不请求其中页面：%s', loc => {
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    requests.push(input)
    return input.endsWith('/sitemap.xml') ? new Response(`<urlset><url><loc>${loc}</loc></url></urlset>`) : new Response('', { status: 404 })
  })
  return runSeoCheck().then(result => {
    expect(result.pages).toEqual([])
    expect(result.findings.some(f => f.level === 'error' && f.check.startsWith('sitemap 的 loc'))).toBe(true)
    expect(requests.every(url => new URL(url).origin === 'http://127.0.0.1:3000')).toBe(true)
    expect(requests.some(url => new URL(url).pathname === '/guides')).toBe(false)
  })
})

// 按实际宿主合同验收，避免把Assets的307误报为应用301回归，或放松完整应用要求。
it.each([
  { full: false, status: 307, accepted: true },
  { full: false, status: 301, accepted: true },
  { full: false, status: 200, accepted: false },
  { full: true, status: 301, accepted: true },
  { full: true, status: 307, accepted: false },
])('尾斜杠状态按模式检查：$full / $status', async ({ full, status, accepted }) => {
  serveStaticHome(status)
  const result = await runSeoCheck({ full })
  expect(result.findings.some(f => f.level === 'error' && f.check.startsWith('尾斜杠 URL'))).toBe(!accepted)
})
