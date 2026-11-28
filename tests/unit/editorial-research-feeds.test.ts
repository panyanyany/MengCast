import { describe, expect, it, vi } from 'vitest'
import { collectResearchFeeds, defaultResearchFeeds, parseResearchFeeds } from '../../scripts/editorial-research-feeds'

const a = 'https://research.example/feed'
const b = 'https://publisher.example/journal'
const update = 'https://research.example/news/update'
const copy = 'https://publisher.example/coverage'
const outside = 'https://research.example/news/old'
const limits = { from: '2026-11-21', to: '2026-11-27' }
const feeds = [{ title: '研究机构', url: a }, { title: '科技媒体', url: b }]
const body = 'Researchers released a verified engineering report that explains a major advance in satellite observations and the following stages.'

const items = (...links: string[]) => '<rss><channel>' +
  links.map(source => `<item><link>${source}</link><pubDate>Tue, 24 Nov 2026 09:00:00 GMT</pubDate></item>`).join('') + '</channel></rss>'
const article = (published: string) => `
  <meta property="article:published_time" content="${published}">
  <article><h1>Satellite engineering report</h1><p>${body}</p></article>`

describe('栏目来源采集', () => {
  it('从已配置来源读取，按原文日期核对并归并转载', async () => {
    const deps = {
      search: vi.fn<typeof fetch>(),
      resolve: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
      request: vi.fn(async (url: URL) => {
        const feed = url.href === a || url.href === b
        return new Response(feed ? url.href === a ? items(update, outside) : items(copy, update) :
          article(url.href === outside ? '2026-11-18' : '2026-11-25'), {
          headers: { 'content-type': feed ? 'application/rss+xml' : 'text/html' },
        })
      }),
    }

    const result = await collectResearchFeeds(limits, feeds, deps)

    expect(deps.search).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      leads: 3,
      stories: [{ source: update, title: 'Satellite engineering report', published: '2026-11-25',
        publisher: '研究机构', relatedSources: [copy] }],
    })
    expect(result.stories).toHaveLength(1)
  })

  it('使用可调整的多方来源，拒绝空清单和非公开链接配置', () => {
    expect(parseResearchFeeds(undefined)).toBeUndefined()
    expect(defaultResearchFeeds.length).toBeGreaterThanOrEqual(3)
    expect(parseResearchFeeds([{ title: ' 研究机构 ', url: a }])).toEqual([{ title: '研究机构', url: a }])
    expect(() => parseResearchFeeds([])).toThrow()
    expect(() => parseResearchFeeds([{ title: '本机', url: 'https://127.0.0.1/feed' }])).toThrow()
    expect(() => parseResearchFeeds([{ title: '带凭据', url: 'https://user:private@research.example/feed' }])).toThrow()
  })

  it('采用原文明确标为发表日期的嵌套时间，忽略未标注的时间和订阅日期', async () => {
    const dated = '2026-11-25T22:15:00Z'
    const time = `<time datetime="${dated}">November 25, 2026</time>`
    const diagnostic = vi.fn()
    const result = await collectResearchFeeds(limits, [feeds[0]], {
      search: vi.fn<typeof fetch>(),
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async (url: URL) => {
        if (url.href === a) return new Response(items(update, outside, copy))
        const articleDate = url.href === update ? `<div itemprop="datePublished"><span>${time}</span></div>`
          : url.href === outside ? time : `<div itemprop="datePublished"><span itemprop="dateModified">${time}</span></div>`
        return new Response(`<article><h1>Satellite engineering report</h1>${articleDate}<p>${body}</p></article>`,
          { headers: { 'content-type': 'text/html' } })
      },
    }, diagnostic)
    expect(result.stories).toMatchObject([{ source: update, published: dated }])
    expect(diagnostic.mock.calls.filter(([event]) => event.result === 'missing-date')).toHaveLength(2)
  })

  it('栏目部分可用时记录失败的域名和状态，诊断省略请求路径和参数', async () => {
    const diagnostic = vi.fn()
    const result = await collectResearchFeeds(limits, [feeds[0], { ...feeds[1], url: `${b}?token=private` }], {
      search: vi.fn<typeof fetch>(),
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async (url: URL) => url.href === a ? new Response(items()) : new Response(null, { status: 403 }),
    }, diagnostic)
    expect(result.searchIncomplete).toBe(true)
    expect(diagnostic).toHaveBeenCalledWith({ stage: 'search', provider: 'rss', host: 'publisher.example', result: 'failed', status: 403 })
    expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/journal|token|private/u)
  })

  it('支持 Atom 非自闭合 link 标签并优先提取 rel="alternate" 原文链接', async () => {
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <link rel="replies" href="https://research.example/comments/1"></link>
        <link rel="alternate" href="${update}"></link>
        <updated>2026-11-25T10:00:00Z</updated>
      </entry>
    </feed>`
    const result = await collectResearchFeeds(limits, [feeds[0]], {
      search: vi.fn<typeof fetch>(),
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async (url: URL) => new Response(url.href === a ? atom : article('2026-11-25'), {
        headers: { 'content-type': url.href === a ? 'application/atom+xml' : 'text/html' },
      }),
    })
    expect(result.stories).toMatchObject([{ source: update, published: '2026-11-25' }])
  })
})
