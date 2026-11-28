import { describe, expect, it, vi } from 'vitest'
import { createPublicTopicsApp } from '../../scripts/mengcast-public-topics'
import { TopicCollectionError, type TopicInput, type TopicPlan } from '../../scripts/editorial-topic-plan'

const origin = 'https://preview.example'
const endpoint = '/api/public/topics'

/** 模拟经过外部搜索与编排核对的匿名节目。 */
async function collect(input: TopicInput): Promise<TopicPlan> {
  const story = {
    title: input.topic, summary: '仅供内部核验的原文摘录', source: 'https://news.example/article',
    published: '2025-01-07', publisher: '示例媒体',
  }
  return {
    title: input.topic, topic: input.topic, mode: 'recent', from: '2025-01-01', to: '2025-01-07',
    stories: [story], sources: [{ id: 's1', story }],
    shots: [{ kind: 'anchor', speaker: 'cat', text: '来源支持的内容。', purpose: '说明事件', reason: '新闻摘要', story, sourceIds: ['s1'] }],
  }
}

/** 使用浏览器会发送的来源头和会话 Cookie 提交采集。 */
function submit(app: ReturnType<typeof createPublicTopicsApp>, topic: string, cookie?: string) {
  return app.request(endpoint, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ topic }),
  })
}

describe('公开主题采集', () => {
  it('公开来源链省略核验原文，只有原访客能继续一个待核问题', async () => {
    const run = vi.fn(async (input: TopicInput) => {
      const plan = await collect(input)
      return {
        ...plan,
        research: {
          criteria: { topic: input.topic, mode: 'recent' as const },
          strategy: 'event' as const,
          initial: { status: 'completed' as const, candidates: 1, checked: 1 },
          sources: [
            { id: 'r1', stage: 'initial' as const, story: plan.stories[0] },
            { id: 'r2', stage: 'follow-up' as const, story: { ...plan.stories[0], source: 'https://news.example/deferred',
              summary: '实验室在星期二正式发布了此前预告的设备检测报告。' } },
          ],
          decisions: [{ index: 0, sourceIds: ['r1'], reason: '新闻摘要', adoptionReason: '公告给出了确切日期', positionReason: '先交代发布进展' }],
          deferred: [{ sourceId: 'r2', reason: 'not-selected' as const, detail: '仅限服务端的备注' }],
          questions: [{
            id: 'q1', sourceId: 'r1', sourceIds: [], status: 'pending' as const,
            question: '何时正式发布？', reason: '确定更新时间', evidenceNeeded: '正式公告',
            impact: '确认日期', quote: '私有引文', query: '私有检索词', subject: '内部实体字段',
          }, ...['实验室在星期二正式发布了此前预告的设备检测报告！', '实验室于星期二正式发布了此前预告的设备检测报告。', '该报告于周二公开。']
            .map((result, index) => ({ id: `q${index + 2}`, sourceId: 'r1', sourceIds: ['r2'], status: 'verified' as const,
              question: '何时正式发布？', reason: '确定更新时间', evidenceNeeded: '正式公告', impact: '确认日期',
              quote: '私有引文', query: '私有检索词', subject: '内部实体字段', result,
            }))],
        },
      }
    })
    const app = createPublicTopicsApp({ origin, collect: run })
    const first = await submit(app, '独立的主题')
    const cookie = first.headers.get('set-cookie')!.split(';')[0]
    const { id } = await first.json<{ id: string }>()
    const result = await app.request(endpoint + '/' + id, { headers: { cookie } })
    const payload = await result.text()
    expect(JSON.parse(payload)).toMatchObject({
      running: false,
      research: {
        sources: [
          { id: 'r1', story: { source: 'https://news.example/article' } },
          { id: 'r2', story: { source: 'https://news.example/deferred' } },
        ],
        questions: [
          { id: 'q1', question: '何时正式发布？', status: 'pending' },
          { id: 'q2', status: 'verified', sourceIds: ['r2'] },
          { id: 'q3', status: 'verified', sourceIds: ['r2'] },
          { id: 'q4', status: 'verified', sourceIds: ['r2'], result: '该报告于周二公开。' },
        ],
        decisions: [{ index: 0, sourceIds: ['r1'], adoptionReason: '公告给出了确切日期' }],
        deferred: [{ sourceId: 'r2', reason: 'not-selected' }],
      },
    })
    expect(payload).not.toMatch(/私有引文|私有检索词|仅供内部核验|内部实体字段|仅限服务端的备注/)
    expect(payload).not.toContain('星期二正式发布了此前预告的设备检测报告')
    const resume = (owner?: string) => app.request(endpoint, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', ...(owner ? { cookie: owner } : {}) },
      body: JSON.stringify({ parentId: id, questionId: 'q1' }),
    })
    expect((await resume()).status).toBe(404)
    expect((await resume(cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0'))).status).toBe(404)
    expect(run).toHaveBeenCalledTimes(1)
    const [continuation, repeated] = [await resume(cookie), await resume(cookie)]
    expect(continuation.status).toBe(202)
    expect(repeated.status).toBe(202)
    expect(await repeated.json()).toEqual(await continuation.json())
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenNthCalledWith(2, { topic: '独立的主题', mode: 'recent' }, expect.any(Function),
      expect.objectContaining({ questionId: 'q1', research: expect.objectContaining({ strategy: 'event' }) }))
  })

  it('不同匿名会话只能读取自己的串联单', async () => {
    const app = createPublicTopicsApp({ origin, collect })
    const [first, second] = await Promise.all([submit(app, '甲主题'), submit(app, '乙主题')])
    expect(first.status).toBe(202)
    expect(second.status).toBe(202)
    const firstSetCookie = first.headers.get('set-cookie')
    expect(firstSetCookie).toMatch(/HttpOnly/)
    expect(firstSetCookie).toMatch(/Secure/)
    expect(firstSetCookie).toMatch(/SameSite=Lax/)
    const cookieA = firstSetCookie!.split(';')[0]
    const cookieB = second.headers.get('set-cookie')!.split(';')[0]
    expect(cookieA).not.toBe(cookieB)
    const [a, b] = await Promise.all([first.json<{ id: string }>(), second.json<{ id: string }>()])
    const own = await app.request(endpoint + '/' + a.id, { headers: { cookie: cookieA } })
    const body = await own.text()
    expect(JSON.parse(body)).toMatchObject({
      running: false,
      episode: { title: '甲主题', shots: [{ name: '猫主播' }], story: { publisher: '示例媒体' } },
    })
    expect(body).not.toContain('仅供内部核验的原文摘录')
    expect((await app.request(endpoint + '/' + b.id, { headers: { cookie: cookieA } })).status).toBe(404)
    expect((await app.request(endpoint + '/' + a.id, { headers: { cookie: cookieB } })).status).toBe(404)
    expect((await app.request(endpoint + '/' + a.id)).status).toBe(404)
  })

  it('失败后仍能读取上一份串联单，过期后返回未找到', async () => {
    let timestamp = 100
    const log = vi.fn()
    const app = createPublicTopicsApp({
      origin, now: () => timestamp, log,
      collect: async (input, diagnostic) => {
        if (input.topic === '无结果') {
          diagnostic({ stage: 'source', result: 'missing-date', host: 'news.example', index: 1 })
          throw new TopicCollectionError('no-results', '没有找到符合条件的报道。', { topic: input.topic, mode: 'recent' })
        }
        return collect(input)
      },
    })
    const first = await submit(app, '上一份')
    const cookie = first.headers.get('set-cookie')!.split(';')[0]
    const { id: original } = await first.json<{ id: string }>()
    const second = await submit(app, '无结果', cookie)
    const { id: failed } = await second.json<{ id: string }>()

    await expect((await app.request(endpoint + '/' + failed, { headers: { cookie } })).json()).resolves.toMatchObject({
      running: false, activity: { code: 'no-results', phase: 'source' }, topicCriteria: { topic: '无结果', mode: 'recent' },
    })
    expect(log).toHaveBeenCalledWith(failed, { stage: 'source', result: 'missing-date', host: 'news.example', index: 1 })
    expect(log).toHaveBeenCalledWith(failed, { stage: 'source', result: 'no-results' })
    await expect((await app.request(endpoint + '/' + original, { headers: { cookie } })).json()).resolves.toMatchObject({
      episode: { title: '上一份' },
    })

    timestamp += 30 * 60 * 1000
    expect((await app.request(endpoint + '/' + original, { headers: { cookie } })).status).toBe(404)
    expect((await submit(app, '重新采集', cookie)).status).toBe(202)
  })

  it('拒绝跨站提交和私有工作台路径，只公开采集就绪状态', async () => {
    const app = createPublicTopicsApp({ origin, collect })
    expect(await (await app.request(endpoint)).json()).toEqual({ topicConfigured: true })
    const response = await app.request(endpoint, {
      method: 'POST', headers: { origin: 'https://other.example', 'content-type': 'application/json' },
      body: JSON.stringify({ topic: '跨站' }),
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect((await submit(app, '')).status).toBe(400)
    for (const path of ['/api/settings', '/api/episode', '/api/episode/generate', '/api/media/example']) {
      expect((await app.request(path)).status).toBe(404)
    }
  })
})
