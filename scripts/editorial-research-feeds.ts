import { isIP } from 'node:net'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { editorialNetwork, limitedBody, requestPublic, type DiscoveryDependencies } from './editorial-http.ts'
import type { TopicDiagnosticSink } from './editorial-topic-diagnostics.ts'
import { TopicSearchError, verifyTopicSources, type TopicNewsResult } from './editorial-topic-news.ts'

export type ResearchFeed = { title: string; url: string }

export const defaultResearchFeeds: readonly ResearchFeed[] = [
  { title: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
  { title: 'MIT News Research', url: 'https://news.mit.edu/rss/research' },
  { title: 'NASA News', url: 'https://www.nasa.gov/feed/' },
]

const feedLimit = 1_048_576
const maxFeeds = 6
const maxArticles = 12

/** 只接受可由公网来源请求器验证的 HTTPS 地址。 */
function feedUrl(value: unknown, base?: URL) {
  if (typeof value !== 'string' || !value || value.length > 2048 || /\s/u.test(value)) return
  const url = URL.parse(value, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.endsWith('.')) return
  return url
}

/** 未配置时使用预设；提供自定义清单时在写入设置前验证。 */
export function parseResearchFeeds(value: unknown): ResearchFeed[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length < 1 || value.length > maxFeeds) {
    throw new Error(`请填写 1 至 ${maxFeeds} 个栏目来源。`)
  }
  const feeds = new Map<string, ResearchFeed>()
  for (const row of value) {
    const title = typeof row?.title === 'string' ? row.title.trim() : ''
    const url = feedUrl(row?.url)
    if (!title || title.length > 80 || /\p{Cc}/u.test(title) || !url || feeds.has(url.href)) {
      throw new Error('栏目来源需有标题及唯一的公网 HTTPS 订阅地址。')
    }
    feeds.set(url.href, { title, url: url.href })
  }
  return [...feeds.values()]
}

/** 按现有 RSS 入口的实体解码规则读取条目字段。 */
function fieldText(markup: string) {
  const unwrapped = markup.replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/u, '$1')
  const visit = (node: DefaultTreeAdapterTypes.Node): string =>
    'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(visit).join('') : ''
  return visit(parseFragment(unwrapped)).trim()
}

/** 从 RSS 或 Atom 条目中提取原文链接；Atom 多 <link> 时优先 rel="alternate" 或无 rel 标签。 */
function extractFeedLink(item: string) {
  const textMatch = /<link\b[^>]*>([\s\S]*?)<\/link>/iu.exec(item)?.[1]
  const inline = textMatch ? fieldText(textMatch) : ''
  if (inline) return inline
  let fallback = ''
  for (const [tag] of item.matchAll(/<link\b[^>]*>/giu)) {
    const href = /\bhref\s*=\s*["']([^"']+)["']/iu.exec(tag)?.[1]
    if (!href) continue
    const rel = /\brel\s*=\s*["']([^"']+)["']/iu.exec(tag)?.[1]?.trim().toLowerCase()
    if (!rel || rel === 'alternate') return fieldText(href)
    if (!fallback) fallback = fieldText(href)
  }
  return fallback
}

/** 订阅日期只用于候选排序，实际纳入仍以原文核对日期为准。 */
function feedLinks(xml: string, base: URL) {
  if (!/<(?:rss|feed)\b/iu.test(xml)) throw new Error('栏目来源未返回 RSS 或 Atom 订阅。')
  const leads = new Map<string, number>()
  for (const [, , item] of xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/giu)) {
    const url = feedUrl(extractFeedLink(item), base)
    if (!url || leads.has(url.href)) continue
    const date = /<(?:pubDate|published|updated)\b[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated)>/iu.exec(item)?.[1]
    leads.set(url.href, date ? Date.parse(fieldText(date)) || 0 : 0)
    if (leads.size >= 50) break
  }
  return [...leads].sort((a, b) => b[1] - a[1]).slice(0, maxArticles).map(([url]) => url)
}

/** 栏目采集按来源轮流分配核查名额，并保留部分来源失败时的其他结果。 */
export async function collectResearchFeeds(
  input: { from?: string; to?: string },
  feeds: readonly ResearchFeed[] = defaultResearchFeeds,
  deps: DiscoveryDependencies = editorialNetwork,
  diagnostic?: TopicDiagnosticSink,
): Promise<TopicNewsResult> {
  const selected = parseResearchFeeds(feeds) ?? defaultResearchFeeds
  const batches = await Promise.allSettled(selected.map(async feed => {
    const address = new URL(feed.url)
    let status: number | undefined
    try {
      const { response, url } = await requestPublic(address, { ...deps, request: async (target, ip) => {
        status = undefined
        const reply = await deps.request(target, ip)
        status = reply.status
        return reply
      } })
      const links = feedLinks((await limitedBody(response, feedLimit)).toString('utf8'), url)
      diagnostic?.({ stage: 'search', provider: 'rss', host: url.hostname, result: 'received', candidates: links.length })
      return { feed, links }
    } catch (error) {
      diagnostic?.({ stage: 'search', provider: 'rss', host: address.hostname, result: 'failed', status })
      throw error
    }
  }))
  const completed = batches.flatMap(batch => batch.status === 'fulfilled' ? [batch.value] : [])
  const searchIncomplete = completed.length !== selected.length
  if (!completed.length) throw new TopicSearchError('所有栏目来源暂不可用。')
  const publishers = new Map<string, string>()
  for (let index = 0; index < maxArticles && publishers.size < maxArticles; index += 1) {
    for (const { feed, links } of completed) {
      const link = links[index]
      if (link && !publishers.has(link)) publishers.set(link, feed.title)
      if (publishers.size >= maxArticles) break
    }
  }
  const result = await verifyTopicSources([...publishers.keys()], input, deps, diagnostic, publishers)
  return { ...result, incomplete: searchIncomplete || result.incomplete, ...(searchIncomplete ? { searchIncomplete } : {}) }
}
