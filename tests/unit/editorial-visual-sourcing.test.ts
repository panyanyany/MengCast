import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createEditorialModel, createEditorialPlan, type EditorialMedia, type EditorialStory } from '../../scripts/editorial-plan.ts'
import { createEditorialWorkbenchVisual } from '../../scripts/editorial-workbench-visual.ts'

const story = {
  title: '潮汐池观测项目', source: 'https://museum.example/report',
  summary: '博物馆使用固定相机记录潮汐池中海星的移动。', published: '2026-11-27',
}
const photo: EditorialMedia = {
  id: 'existing-photo', title: '观测现场', kind: 'image', url: 'https://museum.example/photo.jpg',
  source: story.source, license: 'allowed', caption: '固定相机拍摄的潮汐池',
}
const anchorPlan = { title: '潮汐池观测', stories: [{ sourceId: 's1', shots: [{
  speaker: 'cat', text: '固定相机记录海星的移动。', purpose: '说明情况', reason: '缺少足以核验的镜头。', sourceIds: ['s1'], kind: 'anchor',
}] }] }

const visualTask = (purpose: string) => ({ purpose, critical: true, evidence: story.summary })
const noOriginalMatch = (...taskIds: string[]) => ({ assessments: taskIds.map(needId => ({ needId, matches: [] })) })
const anchorFallback = (...taskIds: string[]) => ({
  ...anchorPlan, stories: [{ sourceId: 's1', shots: [{
    ...anchorPlan.stories[0].shots[0], visualTaskIds: taskIds, visualFallbackReason: '现有来源无可核对的直接画面。',
  }] }],
})

describe('缺口驱动的画面编辑', () => {
  it('报道超过节目名额时先选定新闻，再把已选新闻交给独立的画面任务请求', async () => {
    const sources = [
      story,
      { ...story, title: '展示设备更新', source: 'https://museum.example/equipment' },
      { ...story, title: '公开科学观测记录', source: 'https://museum.example/results' },
    ]
    const model = vi.fn()
      .mockImplementationOnce(async (_system, input) => {
        expect(input.stories.map((candidate: { sourceId: string }) => candidate.sourceId)).toEqual(['s1', 's2', 's3'])
        expect(input.maximumStories).toBe(2)
        return { sourceIds: ['s3', 's1'] }
      })
      .mockImplementationOnce(async (_system, input) => {
        expect(input.stories.map((candidate: { sourceId: string }) => candidate.sourceId)).toEqual(['s3', 's1'])
        expect(input.stories[0]).not.toHaveProperty('media')
        return { stories: [{ sourceId: 's3', needs: [] }, { sourceId: 's1', needs: [] }] }
      })
      .mockImplementationOnce(async (_system, input) => {
        expect(input.visualSourcing.map((group: { sourceId: string }) => group.sourceId)).toEqual(['s3', 's1'])
        return { ...anchorPlan, stories: [{ sourceId: 's3', shots: [{
          ...anchorPlan.stories[0].shots[0], sourceIds: ['s3'],
        }] }] }
      })
      .mockResolvedValue({ approved: true })

    const result = await createEditorialPlan(sources, model, undefined, undefined, {
      inspect: async source => ({ source, links: [], media: [] }),
      search: async () => [], prepareMedia: async () => ({ status: 'failed' }),
    })
    expect(result?.stories).toEqual([sources[2]])
  })

  it('旧背景图未覆盖关键机制时，取得实际评估结果后才补料并编排有原文依据的示意画面', async () => {
    const evidence = '研究人员用蛋白质运送抗生素，再用另一种蛋白质保护未感染组织。'
    const research = { ...story, title: '定向递送与解毒', summary: evidence }
    const oldIllustration = { ...photo, caption: '旧插图展示的是抗菌肽与硅纳米颗粒。' }
    const brief = '标为机制示意。先展示蛋白质运送抗生素，再展示另一种蛋白质保护未感染组织。'
    const search = vi.fn(async () => [])
    const prepareMedia = vi.fn(async (asset: EditorialMedia) => ({ status: 'ready' as const, media: asset }))
    const model = vi.fn()
      .mockImplementationOnce(async (_system, input) => {
        expect(input.stories[0]).not.toHaveProperty('media')
        return { stories: [{ sourceId: 's1', needs: [{ purpose: '解释两步机制', critical: true, evidence }] }] }
      })
      .mockImplementationOnce(async (_system, input) => {
        expect(input.tasks).toMatchObject([{ needId: 's1-v1', purpose: '解释两步机制', evidence, candidates: [oldIllustration] }])
        return { assessments: [{ needId: 's1-v1', matches: [{ id: photo.id, role: 'background', reason: '仅能交代早期研究背景' }] }] }
      })
      .mockImplementationOnce(async (_system, input) => {
        expect(prepareMedia).toHaveBeenCalledOnce()
        expect(input.gaps).toMatchObject([{ needId: 's1-v1', evidence, backgroundIds: [photo.id] }])
        return { gaps: [{ needId: 's1-v1', searches: [{ query: '定向递送原论文机制图', reason: '查找本研究的直接机制图' }], animationBrief: brief }] }
      })
      .mockImplementationOnce(async (_system, input) => {
        expect(search).toHaveBeenCalledOnce()
        expect(input.visualSourcing[0].needs).toMatchObject([{ id: 's1-v1', candidateIds: [], backgroundIds: [photo.id], animationBrief: brief }])
        return { ...anchorPlan, stories: [{ sourceId: 's1', shots: [{
          ...anchorPlan.stories[0].shots[0], kind: 'animation', text: evidence, purpose: '解释两步机制',
          reason: '根据原文展示递送及保护过程', animationBrief: brief, visualTaskIds: ['s1-v1'],
        }] }] }
      })
      .mockResolvedValue({ approved: true, sameEvent: false })

    const plan = await createEditorialPlan([research], model, undefined, undefined, {
      inspect: async () => ({ source: story.source, text: evidence, links: [], media: [oldIllustration] }),
      search, prepareMedia,
    })
    expect(plan).toMatchObject({
      shots: [{ kind: 'animation', animationBrief: brief }],
      visualSourcing: [{ needs: [{ id: 's1-v1', evidence, candidateIds: [], backgroundIds: [photo.id] }] }],
    })
  })

  it('终稿引用了未经本轮画面核验的来源时，可定位校验规则及字段，且不记录模型原文', async () => {
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [] }] })
      .mockResolvedValueOnce({ ...anchorPlan, stories: [{ sourceId: '供应商私有内容' }] })
    const diagnostic = vi.fn()

    await expect(createEditorialPlan([story], model, undefined, undefined, {
      inspect: async () => ({ source: story.source, links: [], media: [] }),
      search: async () => [], prepareMedia: async () => ({ status: 'failed' }),
    }, diagnostic)).rejects.toMatchObject({
      detail: { phase: 'final-rundown', errorCode: 'planning-source-not-permitted', field: 'stories[0].sourceId', allowedIds: ['s1'] },
    })
    const finalEvents = diagnostic.mock.calls.map(([event]) => event).filter(event => event.phase === 'final-rundown')
    expect(finalEvents.map(event => event.result)).toEqual(['started', 'received', 'failed'])
    expect(finalEvents[2]).toMatchObject({
      errorCode: 'planning-source-not-permitted', field: 'stories[0].sourceId', allowedIds: ['s1'], stepId: finalEvents[0].stepId,
    })
    expect(finalEvents[0].stepId).toBeTruthy()
    expect(finalEvents[1].stepId).toBe(finalEvents[0].stepId)
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('供应商私有内容')
  })

  it('已有的合格原文画面满足关键需求时交稿，不再搜索', async () => {
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [visualTask('展示潮汐池的观测现场')] }] })
      .mockResolvedValueOnce({ assessments: [{ needId: 's1-v1', matches: [{
        id: photo.id, role: 'direct', reason: '原图说明明确记录了固定相机观察的潮汐池',
      }] }] })
      .mockResolvedValueOnce({ title: '潮汐池观测', stories: [{ sourceId: 's1', shots: [{
        speaker: 'cat', text: '相机记录了潮汐池中海星的移动。', purpose: '交代观测现场', reason: '原图拍摄对象匹配。',
        sourceIds: ['s1'], kind: 'image', mediaId: photo.id, visualTaskIds: ['s1-v1'],
      }] }] })
      .mockResolvedValue({ approved: true })
    const search = vi.fn(async () => [])
    const plan = await createEditorialPlan([story], model, undefined, undefined, {
      inspect: async () => ({ source: story.source, links: [], media: [photo] }), search,
      prepareMedia: async item => ({ status: 'ready', media: item }),
    })

    expect(search).not.toHaveBeenCalled()
    expect(plan).toMatchObject({
      shots: [{ kind: 'image', media: { id: photo.id } }],
      visualSourcing: [{ source: story.source, needs: [{ purpose: '展示潮汐池的观测现场', candidateIds: [photo.id] }], chosenIds: [photo.id] }],
    })
  })

  it('按登记的来源查找，至多补搜两次并保留口播与失败的不同原因', async () => {
    const linked = 'https://museum.example/working-notes'
    const calls: string[] = []
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [visualTask('显示固定相机如何取景'), visualTask('显示观测场所')] }] })
      .mockResolvedValueOnce(noOriginalMatch('s1-v1', 's1-v2'))
      .mockResolvedValueOnce({ gaps: [
        { needId: 's1-v1', linkedIds: ['https://unknown.example/image', 'l1'],
          searches: [{ query: '潮汐池 固定相机', reason: '找取景资料' }, { query: '博物馆 潮汐池档案', reason: '沿档案馆补查' }] },
        { needId: 's1-v2',
          searches: [{ query: '潮汐池 展览', reason: '找场所照片' }] },
      ] })
      .mockResolvedValueOnce(anchorFallback('s1-v1', 's1-v2'))
      .mockResolvedValue({ approved: true })
    const plan = await createEditorialPlan([story], model, undefined, undefined, {
      inspect: async address => {
        calls.push(address)
        return { source: address, links: address === story.source ? [{ url: linked, label: '项目档案' }] : [], media: [] }
      },
      search: async query => {
        calls.push(query)
        if (query === '潮汐池 固定相机') throw new Error('带凭据的上游错误')
        return []
      },
      prepareMedia: async () => ({ status: 'failed' }),
    })
    expect(calls).toEqual([story.source, linked, '潮汐池 固定相机', '博物馆 潮汐池档案'])
    expect(plan?.visualSourcing?.[0]).toMatchObject({
      oralReason: '缺少足以核验的镜头。', chosenIds: [],
      needs: [{ attempts: [
        { action: 'original', status: 'empty' }, { action: 'linked', status: 'empty', source: linked },
        { action: 'search', status: 'failed' }, { action: 'search', status: 'empty' },
      ] }, { attempts: [{ action: 'original', status: 'empty' }] }],
    })
    expect(JSON.stringify(plan)).not.toContain('带凭据的上游错误')
  })

  it('X 文字作为带出处线索参与定稿，同时保存回复的取得范围与部分成功', async () => {
    const rootPost = 'https://x.com/museum/status/123456789'
    const coverage = { original: 'complete', thread: 'complete', replies: 'partial', replyCount: 0, replyPages: 1, hasMore: true }
    const posts = [{ kind: 'original' as const, id: '123456789', url: rootPost, text: '博物馆贴文补充了观测时间' }]
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [visualTask('查博物馆当事方说明')] }] })
      .mockResolvedValueOnce(noOriginalMatch('s1-v1'))
      .mockResolvedValueOnce({ gaps: [{ needId: 's1-v1', linkedIds: ['l1'] }] })
      .mockResolvedValueOnce(anchorFallback('s1-v1'))
      .mockResolvedValue({ approved: true })
    const plan = await createEditorialPlan([story], model, undefined, undefined, {
      inspect: async address => ({ source: address, links: [{ url: rootPost, label: '博物馆贴文' }], media: [] }),
      search: async () => [], prepareMedia: async () => ({ status: 'failed' }),
      readX: async () => ({ coverage, posts }),
    })
    expect(model.mock.calls[3]?.[1]).toMatchObject({ socialLeads: [{ sourceId: 's1', source: rootPost, posts }] })
    expect(plan?.visualSourcing?.[0]?.needs[0]?.attempts).toContainEqual(expect.objectContaining({
      action: 'x', source: rootPost, status: 'ready', count: 0, coverage,
    }))
    expect(JSON.stringify(plan?.visualSourcing)).not.toContain(posts[0].text)
  })

  it('用新闻所链接的官方页面制作政策摘录图卡，保留官方原文出处', async () => {
    const linked = 'https://agency.example/rules'
    const official = { title: '开放时间规定', source: linked, summary: '潮汐池周一至周五开放，公众须提前预约。', published: '2026-11-25' }
    const excerpt = '公众须提前预约。'
    const card = { ...photo, id: 'official-card', url: linked, source: linked, sourceExcerpt: excerpt }
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [visualTask('展示预约条款')] }] })
      .mockResolvedValueOnce(noOriginalMatch('s1-v1'))
      .mockResolvedValueOnce({ gaps: [{ needId: 's1-v1', linkedIds: ['l1'], cardLinkId: 'l1' }] })
      .mockResolvedValueOnce({ excerpt })
      .mockResolvedValueOnce({ ...anchorPlan, stories: [{ sourceId: 's1', shots: [{
        ...anchorPlan.stories[0].shots[0], kind: 'image', mediaId: card.id, visualTaskIds: ['s1-v1'],
      }] }] })
      .mockResolvedValue({ approved: true })
    const prepareCard = vi.fn(async () => ({ status: 'ready' as const, media: card }))
    const search = vi.fn(async () => [])
    const plan = await createEditorialPlan([story], model, undefined, undefined, {
      inspect: async address => address === story.source
        ? { source: story.source, links: [{ url: linked, label: '官方预约规定' }], media: [] }
        : { source: linked, links: [], media: [], title: official.title, published: official.published, text: official.summary },
      search, prepareMedia: async () => ({ status: 'failed' }), prepareCard,
    })
    expect(prepareCard).toHaveBeenCalledWith(official, excerpt)
    expect(search).not.toHaveBeenCalled()
    expect(plan).toMatchObject({
      shots: [{ kind: 'image', media: { source: linked, sourceExcerpt: excerpt } }],
      visualSourcing: [{ source: story.source, needs: [{ attempts: [
        { action: 'original' }, { action: 'linked', source: linked }, { action: 'card', source: linked, status: 'ready' },
      ] }], chosenIds: [card.id] }],
    })
  })

  it('示意动画与新闻图卡模态不会被原文或关联页的静态论文图短路', async () => {
    const paperFigure: EditorialMedia = {
      id: 'paper-fig', title: '论文附图', kind: 'image', url: 'https://journal.example/fig1.png',
      source: story.source, license: 'unknown', caption: 'Fig. 1 multi-panel chart',
    }
    const brief = '标注「示意」，两步演示固定相机捕捉海星移动轨迹。'
    const cardSummary = { kicker: '核心要点', headline: '固定相机追踪海星移动', metric: '固定机位', points: ['持续记录潮汐池生物移动'] }
    const cardMedia: EditorialMedia = {
      id: 'summary-card-1', title: story.title, kind: 'image', url: story.source,
      source: story.source, license: 'unknown', caption: cardSummary.headline, sourceExcerpt: story.summary,
    }
    const inspect = vi.fn(async (address: string) => ({
      source: address, text: story.summary, links: [{ url: 'https://journal.example/paper', label: '原论文' }], media: [paperFigure],
    }))
    const prepareCard = vi.fn(async () => ({ status: 'ready' as const, media: cardMedia }))
    const prepareMedia = vi.fn(async (asset: EditorialMedia) => ({ status: 'ready' as const, media: asset }))
    const search = vi.fn(async () => [])
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [
        { purpose: '解释追踪机制', modality: 'animation', critical: true, evidence: story.summary },
        { purpose: '展示核心结论', modality: 'card', critical: true, evidence: story.summary },
      ] }] })
      // card 模态跳过原文静图评估；animation 模态就算模型把静图标 direct 也会降级为 background
      .mockImplementationOnce(async (_system, input) => {
        expect(input.tasks).toHaveLength(1)
        expect(input.tasks[0]).toMatchObject({ needId: 's1-v1', modality: 'animation' })
        return { assessments: [{ needId: 's1-v1', matches: [{ id: paperFigure.id, role: 'direct', reason: '论文图' }] }] }
      })
      .mockResolvedValueOnce({ gaps: [
        { needId: 's1-v1', linkedIds: ['l1'], animationBrief: brief },
        { needId: 's1-v2', excerpt: story.summary, card: cardSummary },
      ] })
      .mockResolvedValueOnce({
        title: '潮汐池观测',
        stories: [{ sourceId: 's1', shots: [
          { ...anchorPlan.stories[0].shots[0], speaker: 'dog', kind: 'anchor' },
          { ...anchorPlan.stories[0].shots[0], speaker: 'dog', kind: 'animation', animationTaskId: 's1-v1', visualTaskIds: ['s1-v1'] },
          { ...anchorPlan.stories[0].shots[0], speaker: 'dog', kind: 'image', mediaId: cardMedia.id, visualTaskIds: ['s1-v2'] },
        ] }],
      })
      .mockResolvedValue({ approved: true })

    const plan = await createEditorialPlan([story], model, undefined, undefined, {
      inspect, search, prepareMedia, prepareCard,
    })

    // 未顺着 l1 抓原论文静态图，也没有发起全网补搜
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(search).not.toHaveBeenCalled()
    expect(prepareCard).toHaveBeenCalledWith(story, story.summary, cardSummary)
    expect(plan?.visualSourcing?.[0]?.needs).toMatchObject([
      { id: 's1-v1', modality: 'animation', candidateIds: [], backgroundIds: [paperFigure.id], animationBrief: brief, coverage: 'illustration' },
      { id: 's1-v2', modality: 'card', candidateIds: [cardMedia.id], coverage: 'direct' },
    ])
  })

  it('缺少 caption 图注的裸图禁止在纯文本评估阶段被盲猜标为 direct', async () => {
    const uncaptioned: EditorialMedia = {
      id: 'bare-fig', title: 'Nature Article', kind: 'image', url: 'https://journal.example/fig4.png',
      source: story.source, license: 'unknown',
    }
    const prepareMedia = vi.fn(async (asset: EditorialMedia) => ({ status: 'ready' as const, media: asset }))
    const model = vi.fn()
      .mockResolvedValueOnce({ stories: [{ sourceId: 's1', needs: [visualTask('展示潮汐池观测现场')] }] })
      .mockResolvedValueOnce({ assessments: [{ needId: 's1-v1', matches: [{
        id: uncaptioned.id, role: 'direct', reason: '按论文惯例猜测为现场图',
      }] }] })
      .mockResolvedValueOnce({ gaps: [{ needId: 's1-v1' }] })
      .mockResolvedValueOnce(anchorFallback('s1-v1'))
      .mockResolvedValue({ approved: true })

    const plan = await createEditorialPlan([story], model, undefined, undefined, {
      inspect: async () => ({ source: story.source, links: [], media: [uncaptioned] }),
      search: async () => [], prepareMedia,
    })

    expect(prepareMedia).not.toHaveBeenCalled()
    expect(plan?.visualSourcing?.[0]?.needs[0]).toMatchObject({ candidateIds: [], coverage: 'anchor' })
  })

  it('工作台素材准备阶段拦截分辨率过低的缩略图', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mengcast-visual-dim-'))
    try {
      const tinyPng = Buffer.alloc(24)
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(tinyPng, 0)
      tinyPng.writeUInt32BE(312, 16)
      tinyPng.writeUInt32BE(180, 20)
      await writeFile(join(dir, 'tiny.png'), tinyPng)

      const hdPng = Buffer.alloc(24)
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(hdPng, 0)
      hdPng.writeUInt32BE(1280, 16)
      hdPng.writeUInt32BE(720, 20)
      await writeFile(join(dir, 'hd.png'), hdPng)

      const tools = createEditorialWorkbenchVisual({
        directory: dir,
        cache: async media => media.id === 'tiny' ? 'tiny.png' : 'hd.png',
        register: () => undefined,
      })
      const rejected = await tools.prepareMedia({ ...photo, id: 'tiny' }, '测试低清图')
      expect(rejected).toMatchObject({ status: 'failed', reason: expect.stringContaining('312×180') })
      const accepted = await tools.prepareMedia({ ...photo, id: 'hd' }, '测试高清图')
      expect(accepted).toMatchObject({ status: 'ready', media: { id: 'hd', width: 1280, height: 720 } })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('footage 任务先尝试补搜实拍，补搜无果时再降级制作中文图卡而非提前短路搜索', async () => {
    const search = vi.fn(async () => [])
    const prepareCard = vi.fn(async (target: EditorialStory, excerpt: string) => ({
      status: 'ready' as const,
      media: {
        id: 'fallback-card', kind: 'image' as const, url: target.source, source: target.source,
        title: target.title, license: 'unknown' as const, sourceExcerpt: excerpt,
      },
    }))
    const plan = await createEditorialPlan([story], async (system, input) => {
      if (system.startsWith('你是萌宠联播的画面编辑')) {
        return {
          stories: [{
            sourceId: 's1',
            needs: [
              { purpose: '实拍现场', modality: 'footage', critical: true, evidence: story.summary },
              { purpose: '原理示意', modality: 'animation', critical: false, evidence: story.summary },
              { purpose: '数据图卡', modality: 'card', critical: false, evidence: story.summary },
              { purpose: '结论摘要', modality: 'card', critical: false, evidence: story.summary },
            ],
          }],
        }
      }
      if (system.startsWith('你是萌宠联播的画面素材核对编辑')) {
        return { assessments: [{ needId: 's1-v1', matches: [] }, { needId: 's1-v2', matches: [] }] }
      }
      if (system.startsWith('你是萌宠联播的补材编辑')) {
        return {
          gaps: [
            {
              needId: 's1-v1',
              searches: [{ query: 'solar wing deploy', reason: '查找官方高清实拍' }],
              excerpt: story.summary,
              card: { kicker: '核心进展', headline: '太阳翼顺利展开', points: ['任务团队确认姿态稳定'] },
            },
            {
              needId: 's1-v2',
              animationBrief: '示意：展开太阳翼结构与轨道姿态变化。',
            },
            {
              needId: 's1-v3',
              excerpt: story.summary,
              card: { kicker: '关键数据', headline: '姿态保持稳定', points: ['已完成展开测试'] },
            },
            { needId: 's1-v4' },
          ],
        }
      }
      if (system.startsWith('你是萌宠联播的第二位审稿编辑')) return { approved: true }
      const { media } = input as { media: { candidates: EditorialMedia[] }[] }
      const cardId = media[0]?.candidates[0]?.id ?? 'fallback-card'
      return {
        title: '航天快讯',
        stories: [{
          sourceId: 's1',
          shots: [
            { speaker: 'cat', kind: 'anchor', text: '官方刚刚确认太阳翼成功展开。', purpose: '简短导语', reason: '主播切题', sourceIds: ['s1'] },
            { speaker: 'cat', kind: 'image', mediaId: cardId, text: '团队确认姿态稳定，各项指标正常。', purpose: '展示进展图卡', reason: '实拍缺失时用图卡', sourceIds: ['s1'], visualTaskIds: ['s1-v1'] },
          ],
        }],
      }
    }, undefined, undefined, {
      inspect: async () => ({ source: story.source, title: story.title, text: story.summary, links: [], media: [] }),
      search,
      prepareMedia: async media => ({ status: 'ready', media }),
      prepareCard,
    })
    expect(search).toHaveBeenCalledTimes(1)
    expect(prepareCard).toHaveBeenCalledTimes(2)
    expect(plan?.visualSourcing?.[0]?.needs).toHaveLength(4)
    expect(plan?.visualSourcing?.[0]?.needs[0]).toMatchObject({ candidateIds: ['fallback-card'], coverage: 'direct' })
    expect(plan?.visualSourcing?.[0]?.needs[1]).toMatchObject({ animationBrief: '示意：展开太阳翼结构与轨道姿态变化。' })
    expect(plan?.visualSourcing?.[0]?.needs[2]).toMatchObject({ candidateIds: ['fallback-card'] })
  })
})

describe('采编文本服务切换', () => {
  it('主文本供应商拒绝请求时，备用商使用自己配置的模型和凭据', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('供应商内部错误', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"stories":[]}' } }] }))
    const onAttempt = vi.fn()
    const model = createEditorialModel({ apiBase: 'https://primary.example/v1', model: 'primary', apiKey: 'primary-key' }, fetcher, {
      fallbacks: [{ apiBase: 'https://fallback.example/v1', model: 'backup', apiKey: 'backup-key' }], onAttempt,
    })
    await expect(model('编排节目', {})).resolves.toEqual({ stories: [] })
    expect(fetcher.mock.calls[1]).toEqual(['https://fallback.example/v1/chat/completions', expect.objectContaining({
      headers: { authorization: 'Bearer backup-key', 'content-type': 'application/json' }, body: expect.stringContaining('"model":"backup"'),
    })])
    expect(onAttempt.mock.calls.map(([entry]) => entry.result)).toEqual(['credentials', 'success'])
  })
})
