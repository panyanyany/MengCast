import { describe, expect, it } from 'vitest'
import { createTopicPlan, parseTopicInput } from '../../scripts/editorial-topic-plan'

describe('主题采集条件', () => {
  it('支持主题留空沿用原流程，并拒绝无效日期和倒置范围', () => {
    expect(parseTopicInput({})).toBeUndefined()
    expect(parseTopicInput({ topic: '  ' })).toBeUndefined()
    expect(parseTopicInput({ topic: ' 月球任务 ', mode: 'retrospective', from: '2024-02-29', to: '2024-03-01' }))
      .toEqual({ topic: '月球任务', mode: 'retrospective', from: '2024-02-29', to: '2024-03-01' })
    expect(() => parseTopicInput({ topic: '月球任务', from: '2025-02-29' })).toThrow('日期无效')
    expect(() => parseTopicInput({ topic: '月球任务', from: '2024-03-02', to: '2024-03-01' })).toThrow('开始日期不能晚于结束日期')
  })
})

describe('主题检索失败', () => {
  const now = new Date('2026-11-27T12:00:00Z')
  const recent = async () => ({ mode: 'recent', queries: ['月球任务'] })

  it('近七天没有新进展时显示采用范围，不自动扩大查询', async () => {
    await expect(createTopicPlan({ topic: '月球任务' }, recent, async bounds => {
      expect(bounds).toMatchObject({ mode: 'recent', from: '2026-11-21', to: '2026-11-27' })
      return { stories: [], leads: 2, incomplete: false }
    }, undefined, now)).rejects.toMatchObject({ code: 'no-results' })
  })

  it('普通主题即使模型猜测日期，也保留默认七天', async () => {
    const guessingDates = async () => ({
      mode: 'recent', queries: ['月球任务'],
      from: '2020-11-21', to: '2020-11-27', dateExpression: '月球任务',
    })
    await expect(createTopicPlan({ topic: '月球任务' }, guessingDates, async bounds => {
      expect(bounds).toMatchObject({ mode: 'recent', from: '2026-11-21', to: '2026-11-27' })
      return { stories: [], leads: 0, incomplete: false }
    }, undefined, now)).rejects.toMatchObject({ code: 'no-results' })
  })

  it.each([
    ['最近一周', '2026-11-20', '2026-11-21'],
    ['过去 30 天', '2026-10-28', '2026-10-29'],
  ])('%s 的天数包含结束日期', async (dateExpression, from, expectedFrom) => {
    const topic = `${dateExpression}月球任务`
    const model = async () => ({
      mode: 'recent', queries: ['月球任务'], from, to: '2026-11-27', dateExpression,
    })
    await expect(createTopicPlan({ topic }, model, async bounds => {
      expect(bounds).toMatchObject({ from: expectedFrom, to: '2026-11-27' })
      return { stories: [], leads: 0, incomplete: false }
    }, undefined, now)).rejects.toMatchObject({ code: 'no-results' })
  })

  it.each([
    [{}, '2024-06-09', '2024-06-15'],
    [{ from: '2024-07-02', to: '2024-07-03' }, '2024-07-02', '2024-07-03'],
  ])('自然主题的滚动区间保留明确结束日，表单设置优先', async (override, from, to) => {
    const dateExpression = '截至 2024-06-15 的最近七天'
    const model = async () => ({
      mode: 'recent', queries: ['月球任务'],
      from: '2024-06-08', to: '2024-06-15', dateExpression,
    })
    await expect(createTopicPlan({ topic: dateExpression + '月球任务', ...override }, model,
      async () => ({ stories: [], leads: 0, incomplete: false }), undefined, now))
      .rejects.toMatchObject({ code: 'no-results', criteria: { from, to } })
  })

  it('区别无可核实原文和搜索服务故障', async () => {
    await expect(createTopicPlan({ topic: '月球任务' }, recent,
      async () => ({ stories: [], leads: 1, incomplete: true }), undefined, now))
      .rejects.toMatchObject({ code: 'unverified' })
    await expect(createTopicPlan({ topic: '月球任务' }, recent, async () => {
      throw new Error('上游密钥不应公开')
    }, undefined, now)).rejects.toMatchObject({ code: 'search-failed', message: '主题搜索服务暂不可用，请重试。' })
  })
})

describe('主题串联单', () => {
  const archive = {
    title: '月球任务第一次着陆', source: 'https://example.com/first',
    published: '2019-01-05T08:30:00Z', summary: '团队首次完成月球背面软着陆，测试了后续勘测设备。',
  }
  const publishedLater = {
    title: '月球任务的样本分析', source: 'https://example.com/later',
    published: '2020-12-30T08:30:00Z', summary: '团队公布月壤样本分析结果，确认发现多种矿物。',
  }
  const old = { ...archive, source: 'https://example.com/outside', published: '2018-12-31' }
  const shot = (sourceId: string, sectionTitle: string, quote: string) => ({
    speaker: 'cat', text: quote, purpose: '说明关键进展', reason: '使用原文支持的进展',
    kind: 'anchor', sectionTitle, sourceIds: [sourceId], evidence: [{ sourceId, quote }],
  })
  const now = new Date('2026-11-27T12:00:00Z')

  it('片段编号可解析为原文，专题段可引用不同来源', async () => {
    const result = await createTopicPlan({ topic: '月球任务回顾' }, async (system, input) => {
      if (system.includes('新闻研究员')) return { mode: 'retrospective', queries: ['月球任务'] }
      if (system.includes('第二位审稿编辑')) {
        expect(input).toMatchObject({ shots: [{ evidence: [{ sourceId: 's1', quote: archive.summary }] }, {}] })
        return { approved: true }
      }
      expect(input).toMatchObject({ stories: [{ excerpts: [{ id: 'e1', text: archive.summary }] }, {}] })
      return { title: '月球任务回顾', stories: [{ sourceId: 's1', shots: [
        { ...shot('s1', '首次着陆', archive.summary), evidence: [{ sourceId: 's1', excerptId: 'e1' }] },
        { ...shot('s2', '分析样本', publishedLater.summary), evidence: [{ sourceId: 's2', excerptId: 'e1' }] },
      ] }] }
    }, async () => ({ stories: [archive, publishedLater], leads: 2, incomplete: false }), undefined, now)
    expect(result.shots).toHaveLength(2)
  })

  it.each([
    [true, false, 'unverified'],
    [true, true, 'search-failed'],
    [false, false, 'no-results'],
  ])('全部候选不入选时保留原文核对和搜索的实际状态', async (incomplete, searchIncomplete, code) => {
    let pass = 0
    await expect(createTopicPlan({ topic: '月球任务', mode: 'recent', from: '2020-12-28', to: '2020-12-31' },
      async () => pass++ === 0 ? { mode: 'recent', queries: ['月球任务'] } : { stories: [] },
      async () => ({ stories: [publishedLater], incomplete, searchIncomplete, leads: 2 }), undefined, now))
      .rejects.toMatchObject({ code })
  })

  it('媒体补查失败时仍可用已核实新闻完成主播串联单', async () => {
    let pass = 0
    const plan = await createTopicPlan({ topic: '月球任务', mode: 'recent', from: '2020-12-28', to: '2020-12-31' },
      async (_prompt, input) => {
        switch (pass++) {
          case 0: return { mode: 'recent', queries: ['月球任务'] }
          case 1: return { searches: [{ sourceId: 's1', query: '月球任务档案照' }] }
          case 2:
            expect(input).toMatchObject({ media: [{ sourceId: 's1', candidates: [] }] })
            return { title: '月球进展', stories: [{ sourceId: 's1', eventKey: '样本分析',
              shots: [shot('s1', '样本分析', '团队公布月壤样本分析结果')] }] }
          default: return { approved: true }
        }
      },
      async () => ({ stories: [publishedLater], incomplete: false, leads: 1 }),
      async () => { throw new Error('上游素材不可用') }, now)
    expect(plan.shots).toMatchObject([{ kind: 'anchor', story: publishedLater }])
  })

  it('识别主题里的历史区间，组织一条由不同原文支持的主线', async () => {
    let pass = 0
    const plan = await createTopicPlan({ topic: '2019–2020 年的月球任务回顾' }, async () => {
      if (pass === 2) return { approved: true }
      if (pass++ === 0) return { mode: 'retrospective', queries: ['月球任务'], from: '2019-01-01', to: '2020-12-31', dateExpression: '2019–2020 年' }
      return { title: '月球任务回顾', stories: [{ sourceId: 's1', shots: [
        shot('s1', '首次着陆', '团队首次完成月球背面软着陆'),
        shot('s2', '样本分析', '团队公布月壤样本分析结果'),
      ] }] }
    }, async () => ({ stories: [old, archive, publishedLater], incomplete: false, leads: 3 }), undefined, now)
    expect(plan).toMatchObject({ mode: 'retrospective', from: '2019-01-01', to: '2020-12-31', stories: [archive] })
    expect(plan.shots.map(shot => [shot.sectionTitle, shot.story.source]))
      .toEqual([['首次着陆', archive.source], ['样本分析', publishedLater.source]])
    expect(plan.sources.map(entry => entry.story.source)).toEqual([archive.source, publishedLater.source])
  })

  it('显式模式和日期优先，拒绝超出已核实原文的引述', async () => {
    let pass = 0
    await expect(createTopicPlan({ topic: '月球任务', mode: 'recent', from: '2020-12-28', to: '2020-12-31' }, async () => {
      if (pass++ === 0) return { mode: 'retrospective', queries: ['月球任务'], from: '2019-01-01', to: '2019-12-31' }
      return { title: '月球进展', stories: [{ sourceId: 's1', eventKey: '样本分析',
        shots: [shot('s1', '样本分析', '这句话没有在原文出现过')] }] }
    }, async bounds => {
      expect(bounds).toMatchObject({ mode: 'recent', from: '2020-12-28', to: '2020-12-31' })
      return { stories: [archive, publishedLater], incomplete: false, leads: 2 }
    }, undefined, now)).rejects.toMatchObject({ code: 'unverified' })
  })

  it('审稿能区分出现在原文中的片段和支持段落关键说法的依据', async () => {
    const evidence = '团队公布月壤样本分析结果'
    let pass = 0
    await expect(createTopicPlan({ topic: '月球任务', mode: 'recent', from: '2020-12-28', to: '2020-12-31' }, async (_prompt, input) => {
      if (pass === 2) {
        expect(input).toMatchObject({ shots: [{
          text: '张明因为伪造月壤结果被判刑',
          evidence: [{ sourceId: 's1', quote: evidence }],
        }] })
        return { approved: false }
      }
      if (pass++ === 0) return { mode: 'recent', queries: ['月球任务'] }
      return { title: '月球任务进展', stories: [{
        sourceId: 's1', eventKey: '样本分析',
        shots: [{ ...shot('s1', '样本分析', evidence), text: '张明因为伪造月壤结果被判刑' }],
      }] }
    }, async () => ({ stories: [publishedLater], incomplete: false, leads: 1 }), undefined, now))
      .rejects.toMatchObject({ code: 'unverified' })
  })

  it.each([
    ['Sample-Analysis', 'Sample analysis', false],
    ['公布矿物组成', '完成月壤检测', true],
  ])('合并同一事件的两份原文 %s / %s 并保留引用', async (firstEvent, secondEvent, sameEvent) => {
    const alternate = { ...publishedLater, source: 'https://example.com/other', summary: '另一来源记录团队公布月壤样本分析结果，以及相关设备。' }
    let pass = 0
    const plan = await createTopicPlan({ topic: '月球任务', mode: 'recent', from: '2020-12-28', to: '2020-12-31' }, async () => {
      if (pass === 2) return { approved: true, sameEvent }
      if (pass++ === 0) return { mode: 'recent', queries: ['月球任务'] }
      return { title: '月球进展', stories: [
        { sourceId: 's1', eventKey: firstEvent, shots: [shot('s1', '样本分析', '团队公布月壤样本分析结果')] },
        { sourceId: 's2', eventKey: secondEvent, shots: [shot('s2', '样本分析', '团队公布月壤样本分析结果')] },
      ] }
    }, async () => ({ stories: [publishedLater, alternate], incomplete: false, leads: 2 }), undefined, now)
    expect(plan.stories).toEqual([publishedLater])
    expect(plan.shots).toHaveLength(1)
    expect(plan.shots[0]?.evidence).toEqual([
      { sourceId: 's1', quote: '团队公布月壤样本分析结果' },
      { sourceId: 's2', quote: '团队公布月壤样本分析结果' },
    ])
    expect(plan.sources.map(entry => entry.story.source)).toEqual([publishedLater.source, alternate.source])
  })
})
