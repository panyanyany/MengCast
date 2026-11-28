import { describe, expect, it, vi } from 'vitest'
import { searchTopicNews, TopicSearchError } from '../../scripts/editorial-topic-news'

const link = 'https://publisher.example/terra'
const article = (date: string, title = 'Terra team publishes observation update') => `
  <meta property="og:title" content="${title}">
  <meta property="article:published_time" content="${date}T09:00:00Z">
  <article><p>机构发布了 Terra 地球观测结果，新公布的数据记录了海冰变化与植被覆盖，原始资料由该机构在同一天公开。</p></article>
`
const input = { queries: ['Terra 卫星'], mode: 'recent' as const, from: '2026-11-21', to: '2026-11-27' }

function dependencies(html: string) {
  return {
    search: vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      news_results: [{ link, title: '搜索结果中的标题', snippet: '不得把搜索摘要当证据', iso_date: '2026-11-26' }],
    })),
    resolve: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    request: vi.fn(async (_url: URL) => new Response(html, { headers: { 'content-type': 'text/html' } })),
  }
}

describe('围绕主题发现新闻', () => {
  it('按关键词搜新闻，并用原文日期和正文代替搜索摘要', async () => {
    const deps = dependencies(article('2026-11-23'))
    const result = await searchTopicNews(input, { apiKey: 'test-key' }, deps)

    expect(deps.search).toHaveBeenCalledWith(
      new URL('https://scrappa.co/api/google/news?q=Terra+%E5%8D%AB%E6%98%9F+after%3A2026-11-20+before%3A2026-11-28'),
      expect.objectContaining({ headers: expect.objectContaining({ 'X-API-KEY': 'test-key' }), redirect: 'error' }),
    )
    expect(result).toMatchObject({
      leads: 1, incomplete: false,
      stories: [{ title: 'Terra team publishes observation update', source: link, published: '2026-11-23T09:00:00Z', summary: expect.stringContaining('海冰变化') }],
    })
    expect(result.stories[0]?.summary).not.toContain('不得把搜索摘要当证据')
  })

  it('专题同时搜索新闻与网页，并用原文日期过滤越界结果', async () => {
    const deps = dependencies(article('2026-11-23'))
    const archive = 'https://archive.example/history'
    deps.search.mockResolvedValueOnce(Response.json({ news_results: [{ link }] }))
      .mockResolvedValueOnce(Response.json({ organic_results: [{ link: archive }] }))
    deps.request.mockImplementation(async url => new Response(
      article(url.hostname === 'archive.example' ? '2015-04-01' : '2026-11-23'),
      { headers: { 'content-type': 'text/html' } },
    ))

    const result = await searchTopicNews({ ...input, mode: 'retrospective', from: '2015-04-01', to: '2015-04-01' }, { apiKey: 'test-key' }, deps)

    expect(deps.search).toHaveBeenCalledWith(
      new URL('https://scrappa.co/api/search?query=Terra+%E5%8D%AB%E6%98%9F+after%3A2015-03-31+before%3A2015-04-02&amount=8'),
      expect.any(Object),
    )
    expect(result).toMatchObject({ leads: 2, incomplete: false, stories: [{ source: archive, published: '2015-04-01T09:00:00Z' }] })
    expect(result.stories).toHaveLength(1)
  })

  it('一个专题搜索渠道失败时，仍可采用另一个渠道找到的合格原文', async () => {
    const deps = dependencies(article('2026-11-23'))
    deps.search.mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ organic_results: [{ link }] }))

    await expect(searchTopicNews({ ...input, mode: 'retrospective' }, { apiKey: 'test-key' }, deps)).resolves.toMatchObject({
      leads: 1, incomplete: true, searchIncomplete: true, stories: [{ source: link, published: '2026-11-23T09:00:00Z' }],
    })
  })

  it('专题渠道失败且没有合格原文时，报告搜索失败', async () => {
    const deps = dependencies(article('2020-11-23'))
    deps.search.mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ organic_results: [{ link }] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    const retrospective = { ...input, mode: 'retrospective' as const }

    // 成功渠道只找到超出日期范围的文章，不能将结果视为完整搜索后的未命中。
    await expect(searchTopicNews(retrospective, { apiKey: 'test-key' }, deps)).rejects.toBeInstanceOf(TopicSearchError)
    await expect(searchTopicNews(retrospective, { apiKey: 'test-key' }, deps)).rejects.toBeInstanceOf(TopicSearchError)
  })

  it('归并相同正文的转载及保留出处，缺少原文证据的结果不可编排', async () => {
    const original = 'https://agency.example/report'
    const copy = 'https://newspaper.example/reprint'
    const missing = 'https://another.example/empty'
    const deps = dependencies('')
    deps.search.mockResolvedValueOnce(Response.json({ news_results: [
      { link: original }, { link: copy }, { link: missing },
    ] }))
    deps.request.mockImplementation(async url => new Response(
      url.hostname === 'another.example' ? '<main><p>普通页面，无可核日期。</p></main>' :
        article('2026-11-22').replace('</p>', '科学团队随后发布了完整的数据下载说明，研究人员可以从原始归档取得对应的卫星图像。</p>'),
      { headers: { 'content-type': 'text/html' } },
    ))

    expect(await searchTopicNews(input, { apiKey: 'test-key' }, deps)).toMatchObject({
      leads: 3, incomplete: true, stories: [{ source: original, relatedSources: [copy] }],
    })
  })

  it('区分未命中、来源证据不足和搜索服务故障', async () => {
    const deps = dependencies('<meta property="og:title" content="只有标题">')
    deps.search.mockResolvedValueOnce(Response.json({ news_results: [] }))
    await expect(searchTopicNews(input, { apiKey: 'test-key' }, deps)).resolves.toEqual({ leads: 0, incomplete: false, stories: [] })
    await expect(searchTopicNews(input, { apiKey: 'test-key' }, deps)).resolves.toEqual({ leads: 1, incomplete: true, stories: [] })
    deps.search.mockResolvedValueOnce(new Response('internal details', { status: 403 }))
    await expect(searchTopicNews(input, { apiKey: 'test-key' }, deps)).rejects.toBeInstanceOf(TopicSearchError)
  })

  it('搜索持续返回 500 时只尝试三次，并报告搜索失败', async () => {
    const deps = dependencies('')
    const diagnostic = vi.fn()
    deps.search.mockImplementation(async () => new Response(null, { status: 500 }))
    await expect(searchTopicNews(input, { apiKey: 'test-key' }, deps, diagnostic)).rejects.toThrow('主题搜索服务暂不可用')
    expect(deps.search).toHaveBeenCalledTimes(3)
    const events = diagnostic.mock.calls.map(([event]) => event)
    expect(events.filter(event => event.attemptFinished).map(({ attempt, result, elapsedMs, status }) =>
      ({ attempt, result, elapsedMs, status }))).toEqual([1, 2, 3].map(attempt => ({
      attempt, result: 'temporary', status: 500, elapsedMs: expect.any(Number),
    })))
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ stage: 'search', provider: 'scrappa-news',
      result: 'retry', status: 500, attempt: 2 }))
    expect(diagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'search', provider: 'scrappa-news',
      result: 'http-error', status: 500 }))
    expect(new Set(events.map(event => event.stepId)).size).toBe(1)
  })

  it('主题搜索连接中断后同源重试，正常空结果不会被计为失败', async () => {
    const deps = dependencies('')
    const diagnostic = vi.fn()
    deps.search.mockRejectedValueOnce(new TypeError('private upstream details'))
      .mockResolvedValueOnce(Response.json({ news_results: [] }))

    await expect(searchTopicNews(input, { apiKey: 'test-key' }, deps, diagnostic)).resolves.toEqual({
      leads: 0, incomplete: false, stories: [],
    })
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ stage: 'search', provider: 'scrappa-news',
      result: 'retry', attempt: 2 }))
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ stage: 'search', provider: 'scrappa-news',
      result: 'received', status: 200, candidates: 0 }))
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('private upstream details')
  })
})
