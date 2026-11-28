import { expect, it, vi } from 'vitest'
import { continueTopicInquiry, researchEvidence, researchTopicInquiry } from '../../scripts/editorial-research-inquiry.ts'

const criteria = { topic: '星图任务回顾', mode: 'retrospective' as const, from: '2025-01-01', to: '2025-12-31' }
const original = {
  title: '星图任务采用四项新的测量方法',
  summary: '星图任务由甲机构、乙机构、丙机构、丁机构、戊机构开展公开测量工作。',
  source: 'https://news.example/star-mapping',
  published: '2025-02-06',
}
const proposal = (subject: string) => ({
  sourceId: 'r1',
  quote: original.summary,
  subject,
  question: subject + '在星图任务中公布了哪一种测量方法？',
  reason: '原文说明该机构参与公开测量工作。',
  evidenceNeeded: '机构发布的星图任务测量说明',
  impact: '补充节目对任务技术路线的说明',
  query: subject + ' 星图任务 官方测量说明',
})

it('只展开一轮，至多查四个与原始来源关联的问题', async () => {
  const model = vi.fn(async () => ({ questions: ['甲机构', '乙机构', '丙机构', '丁机构', '戊机构'].map(proposal) }))
  const search = vi.fn(async () => ({ stories: [], leads: 0, incomplete: false }))
  const research = await researchTopicInquiry({ criteria, stories: [original], model, search })

  expect(research.questions.map(({ subject, status }) => [subject, status])).toEqual([
    ['甲机构', 'pending'], ['乙机构', 'pending'], ['丙机构', 'pending'], ['丁机构', 'pending'],
  ])
  expect(search.mock.calls).toHaveLength(4)
  expect(research.sources.map(source => [source.id, source.story.source])).toEqual([['r1', original.source]])
})

it('不执行虚构来源、重复问题或从公开工作线索延伸到私人关系的查询', async () => {
  const approved = proposal('甲机构')
  const model = vi.fn(async () => ({ questions: [
    { ...proposal('乙机构'), sourceId: 'r9' },
    { ...proposal('丙机构'), quote: '丙机构曾经发布一份原文没有的记录。' },
    approved,
    { ...approved, query: '甲机构　星图任务·官方测量说明' },
    { ...proposal('丁机构'), question: '丁机构人员是否出轨？', query: '丁机构人员 出轨对象' },
  ] }))
  const search = vi.fn(async () => ({ stories: [], leads: 0, incomplete: false }))
  const research = await researchTopicInquiry({ criteria, stories: [original], model, search })

  expect(research.questions.map(question => question.query)).toEqual(['甲机构 星图任务 官方测量说明'])
  expect(search).toHaveBeenCalledExactlyOnceWith({
    queries: ['甲机构 星图任务 官方测量说明'], mode: 'retrospective', from: '2025-01-01', to: '2025-12-31',
  })
})

it('一项查询故障时仍保留已有证据，仅重查所选的已保存问题', async () => {
  const confirmed = {
    title: '第一个机构公布测量记录',
    summary: '甲机构公布了星图任务的公开测量记录，使用两颗参考星校准。',
    source: 'https://research.example/method',
    published: '2025-03-04',
  }
  const pending = {
    title: '另一机构的测量项目资料',
    summary: '乙机构发布了其他观测计划，尚未披露星图任务测量方法。',
    source: 'https://research.example/project',
    published: '2025-03-05',
  }
  const model = vi.fn()
    .mockResolvedValueOnce({ questions: ['甲机构', '乙机构'].map(proposal) })
    .mockResolvedValueOnce({ status: 'verified', answer: '甲机构使用两颗参考星校准。', evidence: [{ sourceId: 'r2', quote: confirmed.summary }] })
    .mockResolvedValueOnce({ approved: true })
    .mockResolvedValueOnce({ status: 'verified', answer: '尚无可验证的答案。', evidence: [{ sourceId: 'r3', quote: '原始文件没有这段引文。' }] })
  const search = vi.fn()
    .mockResolvedValueOnce({ stories: [confirmed], leads: 1, incomplete: false })
    .mockRejectedValueOnce(new Error('搜索请求失败'))
    .mockResolvedValueOnce({ stories: [pending], leads: 1, incomplete: false })
  const research = await researchTopicInquiry({ criteria, stories: [original], model, search })
  const [verified, failed] = research.questions

  expect(research.questions).toMatchObject([
    { status: 'verified', result: '甲机构使用两颗参考星校准。', sourceIds: ['r2'] },
    { status: 'failed', sourceIds: [] },
  ])
  expect(researchEvidence(research).map(story => story.source)).toEqual([original.source, confirmed.source])
  await expect(continueTopicInquiry({ criteria, research, questionId: 'q9', model, search })).resolves.toBeUndefined()
  await expect(continueTopicInquiry({ criteria, research, questionId: verified.id, model, search })).resolves.toBeUndefined()
  const resumed = await continueTopicInquiry({ criteria, research, questionId: failed.id, model, search })
  expect(resumed?.questions).toMatchObject([
    { id: verified.id, status: 'verified', sourceIds: ['r2'] },
    { id: failed.id, status: 'failed', failure: 'verification', sourceIds: ['r3'] },
  ])
  expect(research.questions[1].status).toBe('failed')
  expect(search.mock.calls).toHaveLength(3)
  expect(researchEvidence(resumed!).map(story => story.source)).toEqual([original.source, confirmed.source])
})

const newEvidence = {
  title: '星图任务补充公开测量记录',
  summary: '甲机构使用两颗参考星校准，乙机构的校准方式尚未公开。',
  source: 'https://research.example/method',
  published: '2025-03-04',
}

it('逐字引用仍与答案冲突时保持待核，也可重试同一条尚未核实的原文', async () => {
  const model = vi.fn()
    .mockResolvedValueOnce({ questions: [proposal('甲机构')] })
    .mockResolvedValueOnce({ status: 'verified', answer: '甲机构使用三颗参考星校准。', evidence: [{ sourceId: 'r2', quote: newEvidence.summary }] })
    .mockResolvedValueOnce({ approved: false })
    .mockResolvedValueOnce({ status: 'verified', answer: '甲机构使用两颗参考星校准。', evidence: [{ sourceId: 'r2', quote: newEvidence.summary }] })
    .mockResolvedValueOnce({ approved: true })
  const search = vi.fn(async () => ({ stories: [newEvidence], leads: 1, incomplete: false }))
  const research = await researchTopicInquiry({ criteria, stories: [original], model, search })

  expect(research.questions[0]).toMatchObject({ status: 'pending', sourceIds: ['r2'] })
  expect(research.questions[0].result).toBeUndefined()
  expect(researchEvidence(research)).toEqual([original])
  const resumed = await continueTopicInquiry({ criteria, research, questionId: research.questions[0].id, model, search })
  expect(resumed?.questions[0]).toMatchObject({ status: 'verified', sourceIds: ['r2'], result: '甲机构使用两颗参考星校准。' })
  expect(researchEvidence(resumed!)).toEqual([original, newEvidence])
})

it('补查重复首轮或已核实的原文时不会把它们作为新增证据', async () => {
  const firstArticle = { ...original, source: `${original.source}?id=1` }
  const newArticle = { ...newEvidence, source: `${original.source}?id=2` }
  const tracked = (story: typeof firstArticle) => ({ ...story, source: `${story.source}&UTM_Source=feed&fbclid=x&gclid=y#section` })
  const model = vi.fn()
    .mockResolvedValueOnce({ questions: ['甲机构', '乙机构', '丙机构'].map(proposal) })
    .mockResolvedValueOnce({ status: 'verified', answer: '甲机构使用两颗参考星校准。', evidence: [{ sourceId: 'r2', quote: newArticle.summary }] })
    .mockResolvedValueOnce({ approved: true })
  const search = vi.fn()
    .mockResolvedValueOnce({ stories: [tracked(firstArticle), newArticle], leads: 2, incomplete: false })
    .mockResolvedValueOnce({ stories: [tracked(firstArticle)], leads: 1, incomplete: false })
    .mockResolvedValueOnce({ stories: [tracked(newArticle)], leads: 1, incomplete: false })
  const research = await researchTopicInquiry({ criteria, stories: [firstArticle], model, search })

  expect(research.questions).toMatchObject([
    { status: 'verified', sourceIds: ['r2'] },
    { status: 'pending', sourceIds: [] },
    { status: 'pending', sourceIds: [] },
  ])
  expect(model.mock.calls[1][1].sources.map((source: { sourceId: string }) => source.sourceId)).toEqual(['r2'])
  expect(model).toHaveBeenCalledTimes(3)
  expect(researchEvidence(research)).toEqual([firstArticle, newArticle])
})

it('上一轮调查的待核问题 ID 不能触发新一轮调查的补查', async () => {
  const model = vi.fn(async () => ({ questions: [proposal('甲机构')] }))
  const search = vi.fn(async () => ({ stories: [], leads: 0, incomplete: false }))
  const services = { criteria, stories: [original], model, search }
  const previous = await researchTopicInquiry(services)
  const research = await researchTopicInquiry(services)
  await expect(continueTopicInquiry({ ...services, research, questionId: previous.questions[0].id })).resolves.toBeUndefined()
  expect(search).toHaveBeenCalledTimes(2)
})
