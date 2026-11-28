import { describe, expect, it, vi } from 'vitest'
import { createTopicPlan, type TopicSearch } from '../../scripts/editorial-topic-plan'
import type { EditorialModel } from '../../scripts/editorial-plan'

const article = {
  title: '研究机构公开一项新技术', source: 'https://science.example/research',
  published: '2026-11-25', summary: '研究机构发布新型观测仪器，公布了研究结果和适用范围。',
}
const otherArticle = { ...article, title: '其他团队公布实验进展', source: 'https://science.example/experiment' }
const adoptionReason = '原文公布了研究机构的观测仪器，足以核实设备公开这一进展。'
const positionReason = '开头交代本次发布的研究成果'

function planningModel(withFollowup = false): EditorialModel {
  return async system => {
    if (system.includes('新闻研究员')) return { mode: 'recent', queries: ['科技'] }
    if (system.includes('第二位审稿编辑')) return { approved: true }
    const shot = {
      speaker: 'cat', sectionTitle: '公开研究结果', text: '研究机构公布了新的观测仪器。',
      purpose: '交代研究发现', reason: '选择主播来说明进展', adoptionReason, positionReason,
      sourceIds: withFollowup ? ['s1', 's2'] : ['s1'],
      evidence: withFollowup ? [{ sourceId: 's1', excerptId: 'e1' }, { sourceId: 's2', excerptId: 'e1' }] : [{ sourceId: 's1', excerptId: 'e1' }],
      kind: 'anchor',
    }
    return { title: '科技简报', stories: [{ sourceId: 's1', eventKey: 'instrument-research', shots: [shot] }] }
  }
}

describe('主题调研结果和串联单', () => {
  it('宽泛科技主题从预设来源取得证据并连接到最终段落', async () => {
    const search = vi.fn()
    const collectFeeds = vi.fn(async () => ({ stories: [article], leads: 1, incomplete: false }))
    const plan = await createTopicPlan(
      { topic: '最近的科技新闻' }, planningModel(), search, undefined, new Date('2026-11-27'), undefined, { collectFeeds },
    )
    expect(search).not.toHaveBeenCalled()
    expect(collectFeeds).toHaveBeenCalledWith({ from: '2026-11-21', to: '2026-11-27' }, expect.any(Array), undefined, undefined)
    expect(plan.research).toMatchObject({
      strategy: 'feeds', initial: { candidates: 1, checked: 1, status: 'completed' },
      sources: [{ id: 'r1', story: { source: article.source }, stage: 'initial' }],
      decisions: [{ index: 0, sourceIds: ['r1'], adoptionReason, positionReason }],
    })
  })

  it('记录首轮部分失败和实际未采用的已核实来源，并拒绝缺少采用依据的节目', async () => {
    const collectFeeds = vi.fn(async () => ({ stories: [article, otherArticle], leads: 3, incomplete: true, searchIncomplete: true }))
    const collect = (model: EditorialModel) => createTopicPlan({ topic: '最近的科技新闻' }, model, vi.fn(), undefined,
      new Date('2026-11-27'), undefined, { collectFeeds })
    const plan = await collect(planningModel())
    expect(plan.research).toMatchObject({
      initial: { status: 'partial', candidates: 3, checked: 2 },
      deferred: [{ sourceId: 'r2', reason: 'not-selected' }],
    })
    await expect(collect(async (system, input) => {
      const response = await planningModel()(system, input)
      if (system.includes('中文新闻编辑')) {
        const value = response as { stories: { shots: { adoptionReason?: string }[] }[] }
        delete value.stories[0].shots[0].adoptionReason
      }
      return response
    })).rejects.toMatchObject({
      code: 'planning-failed',
      research: { decisions: [], deferred: [{ sourceId: 'r1', reason: 'rundown-unavailable' }, { sourceId: 'r2', reason: 'rundown-unavailable' }] },
    })
  })

  it.each([
    { result: 'planner-unverified', empty: { stories: [], status: 'unverified' } },
    { result: 'no-stories-selected', empty: { stories: [] } },
    { result: 'evidence-reference-invalid', evidence: [{ sourceId: 's1', excerptId: '私有模型内容' }] },
    { result: 'evidence-reference-missing', evidence: [] },
    { result: 'reviewer-rejected', approval: false },
    { result: 'reviewer-response-invalid', approval: '私有模型内容' },
  ])('后台记录 $result，公开采集保持统一错误', async ({ result, empty, evidence, approval }) => {
    const diagnostic = vi.fn()
    const collectFeeds = async () => ({ stories: [article], leads: 1, incomplete: false })
    const model: EditorialModel = async (system, input) => {
      if (system.includes('第二位审稿编辑')) return { approved: approval, detail: '私有模型内容' }
      const response = await planningModel()(system, input)
      if (!system.includes('中文新闻编辑')) return response
      if (empty) return { ...empty, detail: '私有模型内容' }
      const plan = response as { stories: { shots: { evidence: unknown[] }[] }[] }
      if (evidence) plan.stories[0].shots[0].evidence = evidence
      return plan
    }
    await expect(createTopicPlan({ topic: '最近的科技新闻' }, model, vi.fn(), undefined,
      new Date('2026-11-27'), diagnostic, { collectFeeds })).rejects.toMatchObject({
      code: 'unverified', message: '暂未找到能够核实该主题的可靠原文。',
    })
    expect(diagnostic).toHaveBeenCalledWith({ stage: 'planning', result })
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('私有模型内容')
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(article.summary)
  })

  it.each([
    { titles: ['公开研究结果', '说明实验进展'], reasons: ['从本段引入事件，再播报「说明实验进展」。', '接在「公开研究结果」之后，完成本组信息的交代。'] },
    { titles: [undefined, undefined], reasons: ['从本段引入事件，再播报下一段。', '接在上一段之后，完成本组信息的交代。'] },
  ])('审稿合并同一事件后，节目依据对应最终播出的相邻段落 $titles', async ({ titles, reasons }) => {
    const collectFeeds = vi.fn(async () => ({ stories: [article, otherArticle], leads: 2, incomplete: false }))
    const model: EditorialModel = async (system, input) => {
      if (system.includes('第二位审稿编辑')) return { approved: true, sameEvent: true }
      const response = await planningModel()(system, input)
      if (!system.includes('中文新闻编辑')) return response
      const first = response as { title: string; stories: { sourceId: string; eventKey: string; shots: Record<string, unknown>[] }[] }
      const [opening] = first.stories
      const [shot] = opening.shots
      return { ...first, stories: [
        { ...opening, shots: [{ ...shot, sectionTitle: titles[0] }] },
        { sourceId: 's2', eventKey: 'experiment', shots: [{
          ...shot, sectionTitle: titles[1], text: '另一团队公布实验进展。', sourceIds: ['s2'],
          evidence: [{ sourceId: 's2', excerptId: 'e1' }], positionReason: '作为第二条新闻开场。',
        }] },
      ] }
    }
    const plan = await createTopicPlan({ topic: '最近的科技新闻' }, model, vi.fn(), undefined,
      new Date('2026-11-27'), undefined, { collectFeeds })
    expect(plan.stories).toHaveLength(1)
    expect(plan.research?.decisions).toMatchObject([
      { index: 0, sourceIds: ['r1'], positionReason: reasons[0] },
      { index: 1, sourceIds: ['r2'], positionReason: reasons[1] },
    ])
  })

  it('未配置的宽泛栏目返回失败，不读取无关科技来源或搜索栏目名', async () => {
    const search = vi.fn()
    const collectFeeds = vi.fn()
    const model = vi.fn(async () => ({ mode: 'recent', queries: ['足球'], researchStrategy: 'feeds' }))
    await expect(createTopicPlan(
      { topic: '最近的足球新闻' }, model, search, undefined, new Date('2026-11-27'), undefined, { collectFeeds },
    )).rejects.toMatchObject({ code: 'no-results', research: { strategy: 'feeds', initial: { status: 'failed', checked: 0 } } })
    expect(search).not.toHaveBeenCalled()
    expect(collectFeeds).not.toHaveBeenCalled()
  })

  it('续查只重试指定的待核问题，确认后的原文可进入串联单', async () => {
    const supplemental = {
      title: '研究机构公开观测仪器的技术报告', source: 'https://science.example/report',
      published: '2026-11-26', summary: '研究机构公布观测仪器的技术报告和完整数据。',
    }
    const topic = '研究机构发布观测仪器'
    const query = '研究机构 观测报告'
    const search = vi.fn<TopicSearch>().mockResolvedValueOnce({ stories: [article], leads: 1, incomplete: false })
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce({ stories: [supplemental], leads: 1, incomplete: false })
    const model = vi.fn<EditorialModel>(async (system, input) => {
      if (system.includes('新闻调查编辑')) {
        return { questions: [{ sourceId: 'r1', quote: article.summary, subject: '研究机构', question: '研究机构是否公布了技术报告？',
          reason: '首轮报道无法确定报告是否已经发布', evidenceNeeded: '机构提供的技术报告', impact: '决定能否交代研究数据', query }] }
      }
      if (system.includes('补查核验编辑')) {
        return { status: 'verified', answer: '研究机构公布了技术报告。', evidence: [{ sourceId: 'r2', quote: supplemental.summary }] }
      }
      if (system.includes('独立证据复核编辑')) return { approved: true }
      return planningModel(search.mock.calls.length === 3)(system, input)
    })
    const now = new Date('2026-11-27')
    const first = await createTopicPlan({ topic }, model, search, undefined, now, undefined, {})
    const research = first.research!
    const [question] = research.questions
    expect(question).toMatchObject({ status: 'failed', sourceIds: [] })
    const next = await createTopicPlan({ topic }, model, search, undefined, now, undefined, {
      continuation: { research, questionId: question.id },
    })
    expect(search.mock.calls.map(([input]) => input.queries)).toEqual([['科技'], [query], [query]])
    expect(model.mock.calls.filter(([system]) => system.includes('新闻研究员'))).toHaveLength(1)
    expect(next.research).toMatchObject({
      questions: [{ id: question.id, status: 'verified', sourceIds: ['r2'] }],
      sources: [{ id: 'r1', stage: 'initial' }, { id: 'r2', story: { source: supplemental.source }, stage: 'follow-up' }],
      decisions: [{ index: 0, sourceIds: ['r1', 'r2'] }],
    })
  })
})
