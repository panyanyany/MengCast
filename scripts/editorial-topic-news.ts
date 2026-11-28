import { randomUUID } from 'node:crypto'
import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import { EditorialBodyLimitError, editorialNetwork, limitedBody, readEditorialPage, type DiscoveryDependencies } from './editorial-http.ts'
import type { EditorialStory } from './editorial-plan.ts'
import { callEditorialProviders, editorialHttpError, EditorialProviderError } from './editorial-retry.ts'
import type { TopicDiagnosticSink } from './editorial-topic-diagnostics.ts'

export type TopicMode = 'recent' | 'retrospective'
export type TopicStory = EditorialStory & { publisher?: string; relatedSources?: string[] }
export type TopicNewsInput = { queries: string[]; mode: TopicMode; from?: string; to?: string }
export type TopicNewsResult = { stories: TopicStory[]; incomplete: boolean; searchIncomplete?: boolean; leads: number }

export class TopicSearchError extends Error {}

const searchBodyLimit = 1_048_576
const articleLimit = 12
type Element = DefaultTreeAdapterTypes.Element

/** 搜索结果只提供线索链接，不读取其中的摘要与发布日期。 */
async function searchLinks(query: string, kind: 'news' | 'web', apiKey: string, deps: DiscoveryDependencies, diagnostic?: TopicDiagnosticSink) {
  const news = kind === 'news'
  const provider = 'scrappa-' + kind
  const stepId = randomUUID()
  const url = new URL(news ? 'https://scrappa.co/api/google/news' : 'https://scrappa.co/api/search')
  url.searchParams.set(news ? 'q' : 'query', query)
  if (!news) url.searchParams.set('amount', '8')
  let previous: { attempt: number; status?: number } | undefined
  try {
    // 新闻与网页搜索分别报告结果，现有配置没有可提供同种响应的备用供应商。
    const { value } = await callEditorialProviders([{ name: provider, async request(signal) {
      if (previous) diagnostic?.({ stage: 'search', stepId, provider, result: 'retry', attempt: previous.attempt + 1,
        ...(previous.status !== undefined && { status: previous.status }),
      })
      const response = await deps.search(url, {
        headers: { accept: 'application/json', 'X-API-KEY': apiKey }, redirect: 'error', signal,
      })
      if (!response.ok) {
        const failure = editorialHttpError(response)
        await response.body?.cancel().catch(() => undefined)
        throw failure
      }
      try {
        const data = JSON.parse((await limitedBody(response, searchBodyLimit)).toString('utf8')) as
          { news_results?: unknown; organic_results?: unknown } | null
        const list = news ? data?.news_results : data?.organic_results
        if (Array.isArray(list)) {
          const links = list.flatMap(item => {
            const link: unknown = item?.link
            return typeof link === 'string' && link.length <= 2048 ? [link] : []
          }).slice(0, articleLimit)
          return { links, candidates: list.length, status: response.status }
        }
      } catch (error) {
        if (error instanceof EditorialBodyLimitError) diagnostic?.({
          stage: 'search', stepId, provider, result: 'failed', errorCode: 'search-size-exceeded',
          bytes: error.bytes, limitBytes: error.limitBytes, sizeSource: error.sizeSource,
        })
        // 搜索服务的错误文本可能包含营运信息。
      }
      throw new EditorialProviderError('invalid-response', { status: response.status })
    } }], { timeoutMs: 30_000, attemptTimeoutMs: 10_000, onAttempt(event) {
      diagnostic?.({ stage: 'search', stepId, ...event, attemptFinished: true })
      if (event.result !== 'success') previous = event
    } })
    diagnostic?.({ stage: 'search', stepId, provider, result: 'received', status: value.status, candidates: value.candidates })
    return value.links
  } catch (error) {
    if (error instanceof EditorialProviderError) {
      if (error.code === 'invalid-response') {
        diagnostic?.({ stage: 'search', stepId, provider, result: 'invalid-response', status: error.status })
        throw new TopicSearchError('主题搜索服务返回无法读取的结果。', { cause: error })
      }
      if (error.status !== undefined) {
        diagnostic?.({ stage: 'search', stepId, provider, result: 'http-error', status: error.status })
        throw new TopicSearchError(`主题搜索返回 HTTP ${error.status}。`, { cause: error })
      }
    }
    diagnostic?.({ stage: 'search', stepId, provider, result: 'request-failed' })
    // 不传播连接异常中的实际请求地址或凭据。
    throw new TopicSearchError('主题搜索请求失败。')
  }
}

function attr(element: Element, name: string) {
  return element.attrs.find(item => item.name === name)?.value
}

/** 沿父级传递发表日期标记，遇到其他微数据属性或新的作用域即停止继承。 */
function* elements(node: DefaultTreeAdapterTypes.ParentNode, inArticle = false, inMain = false, inPublicationDate = false): Generator<{
  element: Element; inArticle: boolean; inMain: boolean; inPublicationDate: boolean
}> {
  for (const child of node.childNodes) {
    if (!('tagName' in child) || ['aside', 'footer', 'nav', 'template'].includes(child.tagName)) continue
    const article = inArticle || child.tagName === 'article'
    const main = inMain || child.tagName === 'main'
    const property = attr(child, 'itemprop')
    const publicationDate = property === 'datePublished' ||
      (inPublicationDate && property === undefined && attr(child, 'itemscope') === undefined)
    yield { element: child, inArticle: article, inMain: main, inPublicationDate: publicationDate }
    yield* elements(child, article, main, publicationDate)
  }
}

function string(value: unknown, limit: number) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, limit) : ''
}

function text(node: DefaultTreeAdapterTypes.Node): string {
  if ('value' in node) return node.value
  if ('childNodes' in node && (!('tagName' in node) || !['script', 'style', 'noscript', 'template'].includes(node.tagName))) {
    return node.childNodes.map(text).join('')
  }
  return ''
}

function publication(value: unknown) {
  const date = string(value, 44)
  const calendar = date.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}(?:$|[T ])/u.test(date) || !Number.isFinite(Date.parse(date))) return
  if (new Date(calendar).toISOString().slice(0, 10) === calendar) return date
}

/** 搜索日期条件用于缩小线索范围，最后仍采用原页的日期判断。 */
function datedQuery(query: string, from?: string, to?: string) {
  function adjacent(value: string | undefined, days: number) {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || !publication(value)) return
    const date = new Date(value)
    date.setUTCDate(date.getUTCDate() + days)
    return date.toISOString().slice(0, 10)
  }
  const after = adjacent(from, -1)
  const before = adjacent(to, 1)
  return [query, after && 'after:' + after, before && 'before:' + before].filter(Boolean).join(' ')
}

type Article = { headline?: unknown; datePublished?: unknown; articleBody?: unknown; publisher?: { name?: unknown } }

function metadata(value: unknown, depth = 0): Article | undefined {
  if (depth > 4 || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 50)) {
      const found = metadata(item, depth + 1)
      if (found) return found
    }
    return
  }
  const node = value as Article & { '@type'?: unknown; '@graph'?: unknown; mainEntity?: unknown }
  const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']]
  if (types.some(type => typeof type === 'string' && /(?:^|\/)\w*Article$/u.test(type))) return node
  return metadata(node['@graph'], depth + 1) ?? metadata(node.mainEntity, depth + 1)
}

/** 从已读取的原页提取出处、明确的发表日期及页面正文片段。 */
function articleFromPage(html: string, url: URL, reject: (reason: string) => void): TopicStory | undefined {
  const meta = new Map<string, string>()
  const articleParagraphs: string[] = []
  const mainParagraphs: string[] = []
  let schema: Article | undefined
  let headline = ''
  let browserTitle = ''
  let dated = ''
  for (const { element, inArticle, inMain, inPublicationDate } of elements(parse(html))) {
    if (element.tagName === 'meta') {
      const name = attr(element, 'property') ?? attr(element, 'name') ?? attr(element, 'itemprop')
      const content = attr(element, 'content')
      if (name && content && !meta.has(name.toLowerCase())) meta.set(name.toLowerCase(), content)
    } else if (element.tagName === 'script' && attr(element, 'type') === 'application/ld+json' && !schema) {
      try {
        const json = element.childNodes.map(text).join('')
        schema = metadata(JSON.parse(json))
      } catch { /* 无效结构化数据不影响之后读取原页标记。 */ }
    } else if (element.tagName === 'h1' && !headline) headline = string(text(element), 160)
    else if (element.tagName === 'title') browserTitle = string(text(element), 160)
    else if (element.tagName === 'time' && inPublicationDate) dated ||= attr(element, 'datetime') ?? ''
    else if (element.tagName === 'p' && (inArticle || inMain)) {
      const paragraph = string(text(element), 1800)
      const target = inArticle ? articleParagraphs : mainParagraphs
      if (paragraph.length >= 18 && target.length < 8) target.push(paragraph)
    }
  }

  const title = string(schema?.headline, 160) || string(meta.get('og:title'), 160) || headline || browserTitle
  const published = publication(schema?.datePublished) ?? publication(meta.get('article:published_time')) ??
    publication(meta.get('datepublished')) ?? publication(dated)
  const summary = string(schema?.articleBody, 1800) || string((articleParagraphs.length ? articleParagraphs : mainParagraphs).join(' '), 1800)
  if (!title || !published || summary.length < 30) {
    reject('missing-' + [!title && 'title', !published && 'date', summary.length < 30 && 'body'].filter(Boolean).join('-'))
    return
  }
  const publisher = string(schema?.publisher?.name ?? meta.get('og:site_name'), 100)
  return { title, source: url.href, published, summary, ...(publisher ? { publisher } : {}) }
}

/** 主题采集限制查询数和原页数。只把能从原文验证标题、时间和正文的报道交给编排。 */
export async function searchTopicNews(
  input: TopicNewsInput,
  config: { apiKey: string },
  deps: DiscoveryDependencies = editorialNetwork,
  diagnostic?: TopicDiagnosticSink,
): Promise<TopicNewsResult> {
  const queries = [...new Set(input.queries.map(query => query.trim()).filter(query => query.length > 0 && query.length <= 240))].slice(0, 2)
  const apiKey = config.apiKey.trim()
  if (!apiKey || !queries.length) throw new TopicSearchError('主题搜索缺少有效查询或凭据。')
  const kinds = input.mode === 'retrospective' ? ['news', 'web'] as const : ['news'] as const
  const searches = await Promise.allSettled(queries.flatMap(query => kinds.map(kind => searchLinks(
    datedQuery(query, input.from, input.to), kind, apiKey, deps, diagnostic,
  ))))
  // 某个渠道失败时仍核对其他渠道的结果，避免丢掉可用原文。
  const batches = searches.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
  const failedSearch = searches.find(result => result.status === 'rejected')
  if (!batches.length) throw new TopicSearchError('主题搜索服务暂不可用。', { cause: failedSearch?.reason })
  // 轮流取多个查询的结果，避免首个结果列表占满全部核查名额。
  const ranked: string[] = []
  for (let index = 0; index < articleLimit; index++) {
    for (const batch of batches) if (batch[index]) ranked.push(batch[index])
  }
  const links = [...new Set(ranked)].slice(0, articleLimit)
  const result = await verifyTopicSources(links, input, deps, diagnostic)
  if (!result.stories.length && failedSearch) {
    throw new TopicSearchError('部分主题搜索未完成，暂无法确认是否有符合条件的报道。', { cause: failedSearch.reason })
  }
  return {
    ...result,
    incomplete: Boolean(failedSearch) || result.incomplete,
    ...(failedSearch ? { searchIncomplete: true } : {}),
  }
}

/** 原站正文、时间与转载归并使用同一核查规则，适用于搜索和栏目来源。 */
export async function verifyTopicSources(
  links: readonly string[],
  input: Pick<TopicNewsInput, 'from' | 'to'>,
  deps: DiscoveryDependencies,
  diagnostic?: TopicDiagnosticSink,
  publishers?: ReadonlyMap<string, string>,
): Promise<TopicNewsResult> {
  const pages = await Promise.all(links.map(async (link, index) => {
    const host = URL.parse(link)?.hostname
    const stepId = randomUUID()
    const started = performance.now()
    const mark = (result: string, status?: number, limits?: EditorialBodyLimitError) => diagnostic?.({
      stage: 'source', stepId, host, index: index + 1, result, status, elapsedMs: Math.round(performance.now() - started),
      ...(limits && { errorCode: 'source-size-exceeded', bytes: limits.bytes, limitBytes: limits.limitBytes, sizeSource: limits.sizeSource }),
    })
    try {
      const page = await readEditorialPage(link, deps)
      if (!page) return mark('not-html')
      const story = articleFromPage(page.html, page.url, mark)
      if (story) {
        const date = story.published.slice(0, 10)
        mark((input.from && date < input.from) || (input.to && date > input.to) ? 'outside-date-range' : 'parsed')
        story.publisher ??= publishers?.get(link)
      }
      return story
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const status = /返回 HTTP (\d{3})。$/.exec(message)?.[1]
      const reason = message.includes('体积') ? 'body-too-large'
        : message.includes('重定向') ? 'redirect-failed'
          : message.includes('公网') ? 'url-rejected' : 'read-failed'
      mark(status ? 'http-error' : reason, status ? Number(status) : undefined, error instanceof EditorialBodyLimitError ? error : undefined)
      return undefined
    }
  }))
  const stories: TopicStory[] = []
  const knownUrls = new Set<string>()
  const copies = new Map<string, TopicStory>()
  for (const story of pages) {
    if (!story || knownUrls.has(story.source)) continue
    const date = story.published.slice(0, 10)
    if ((input.from && date < input.from) || (input.to && date > input.to)) continue
    knownUrls.add(story.source)
    const content = story.summary.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
    const duplicate = content.length >= 45 ? copies.get(content) : undefined
    if (duplicate) {
      duplicate.relatedSources ??= []
      duplicate.relatedSources.push(story.source)
      continue
    }
    if (content.length >= 45) copies.set(content, story)
    stories.push(story)
  }
  diagnostic?.({ stage: 'source', result: 'finished', candidates: links.length, accepted: stories.length })
  return {
    stories,
    incomplete: pages.some(page => !page),
    leads: links.length,
  }
}
