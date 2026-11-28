import { describe, expect, it, vi } from 'vitest'
import { createEditorialModel, createEditorialPlan } from '../../scripts/editorial-plan'
import type { EditorialMedia } from '../../scripts/editorial-plan'

const terra = { title: 'Terra 观测任务', summary: 'NASA 说明 Terra 将停止科学观测。', source: 'https://example.com/terra', published: '2026-11-17' }
const voyager = { title: '旅行者一号', summary: 'NASA 确认旅行者一号抵达一光日。', source: 'https://example.com/voyager', published: '2026-11-19' }
const earthShot = { kind: 'anchor', speaker: 'dog', text: 'NASA 表示，泰拉卫星将停止科学观测。', purpose: '交代最新进展', reason: '用主播明确交代消息来源', sourceIds: ['s1'] }
const spaceShot = { kind: 'animation', speaker: 'cat', text: '旅行者一号已经抵达距地球一光日的位置。', purpose: '说明信号传播距离', reason: '路径动画可以展示传播过程', sourceIds: ['s2'], animationBrief: '示意探测器发出的信号飞向地球。' }

describe('节目声画计划', () => {
  it('按模型选择的播出顺序返回带依据的新闻和镜头', async () => {
    const plan = await createEditorialPlan([terra, voyager], async () => ({
      title: '深空和地球',
      stories: [{ sourceId: 's2', shots: [spaceShot] }, { sourceId: 's1', shots: [earthShot] }],
    }))
    expect(plan?.stories).toEqual([voyager, terra])
    expect(plan?.shots).toEqual([{ ...spaceShot, story: voyager }, { ...earthShot, story: terra }])
  })

  it('只有一条入选时可制作简报，没有合格新闻时可返回空结果', async () => {
    const plan = await createEditorialPlan([terra, voyager], async () => ({
      title: '地球观测', stories: [{ sourceId: 's1', shots: [earthShot] }],
    }))
    expect(plan?.stories).toEqual([terra])
    await expect(createEditorialPlan([terra, voyager], async () => ({ stories: [] }))).resolves.toBeUndefined()
    await expect(createEditorialPlan([], async () => { throw new Error('无候选不应发起付费请求') })).resolves.toBeUndefined()
  })

  it.each([
    { ...earthShot, kind: 'download' },
    { ...earthShot, sourceIds: ['made-up'] },
    { ...earthShot, kind: 'image', mediaId: 'unknown-image' },
    { ...spaceShot, sourceIds: ['s1'], animationBrief: '' },
  ])('拒绝无效素材、证据或镜头操作 %#', async shot => {
    await expect(createEditorialPlan([terra], async () => ({
      title: '地球观测', stories: [{ sourceId: 's1', shots: [shot] }],
    }))).rejects.toThrow('文本服务没有返回可用的声画计划。')
  })

  it('补查后选择许可未知的候选，不把明确禁止的候选交给模型选用', async () => {
    const photo: EditorialMedia = {
      id: 'photo', kind: 'image', title: 'Terra 发射前照片', url: 'https://media.example.com/terra.jpg',
      source: 'https://example.com/archives', license: 'unknown', caption: '发射前在装配间测试的卫星',
      createdAt: '1999-06-02', capturedAt: '1999-06-01', published: '2026-11-17',
    }
    const forbidden: EditorialMedia = { ...photo, id: 'blocked', license: 'prohibited' }
    const discover = vi.fn(async () => [forbidden, photo])
    const model = vi.fn()
      .mockResolvedValueOnce({ searches: [{ sourceId: 's1', query: 'Terra 发射前 档案照片' }] })
      .mockResolvedValueOnce({
        title: '地球观测',
        stories: [{ sourceId: 's1', shots: [{ ...earthShot, kind: 'image', mediaId: 'photo' }] }],
      })

    const plan = await createEditorialPlan([terra], model, discover)
    expect(discover).toHaveBeenCalledWith('Terra 发射前 档案照片', terra)
    expect(model.mock.calls[1]?.[1]).toMatchObject({ media: [{ sourceId: 's1', candidates: [photo] }] })
    expect(plan?.shots[0]?.media).toEqual(photo)
  })

  it('按模型给定的顺序保存段内照片、示意动画和资料视频', async () => {
    const photo: EditorialMedia = { id: 'p1', kind: 'image', title: '照片', url: 'https://example.com/photo.jpg', source: terra.source, license: 'allowed' }
    const video: EditorialMedia = { ...photo, id: 'v1', kind: 'video', title: '视频', url: 'https://example.com/video.mp4' }
    const { kind: _kind, ...narration } = earthShot
    const visuals = [{ kind: 'image', mediaId: 'p1' }, { kind: 'animation', animationBrief: '展示观测路径变化。' }, { kind: 'video', mediaId: 'v1' }]
    const model = (visuals: unknown[]) => vi.fn()
      .mockResolvedValueOnce({ searches: [{ sourceId: 's1', query: '地球观测档案' }] })
      .mockResolvedValueOnce({ title: '地球观测', stories: [{ sourceId: 's1', shots: [{ ...narration, visuals }] }] })
    const plan = await createEditorialPlan([terra], model(visuals), async () => [photo, video])
    expect(plan?.shots[0]?.visuals).toEqual([
      { kind: 'image', media: photo }, { kind: 'animation', animationBrief: '展示观测路径变化。' }, { kind: 'video', media: video },
    ])
    await expect(createEditorialPlan([terra], model([{ kind: 'anchor' }, ...visuals.slice(1)]), async () => [photo, video])).rejects.toThrow('声画计划')
    await expect(createEditorialPlan([terra], model([{ kind: 'image', mediaId: 'missing' }, ...visuals.slice(1)]), async () => [photo, video])).rejects.toThrow('声画计划')
  })

  it('拒绝超出补查预算或重复请求补查的声画计划', async () => {
    const discover = vi.fn(async () => [])
    const query = { sourceId: 's1', query: 'Terra 档案' }
    await expect(createEditorialPlan([terra], async () => ({ searches: [query, query] }), discover)).rejects.toThrow('文本服务没有返回可用的声画计划。')
    expect(discover).not.toHaveBeenCalled()

    await expect(createEditorialPlan([terra], async () => ({ searches: [query] }), discover)).rejects.toThrow('文本服务没有返回可用的声画计划。')
    expect(discover).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('修订关键画面时只替换有问题的段落，再送实际串联单审稿（审稿发现 %s）', async auditFindsIssue => {
    const archive: EditorialMedia = { id: 'old-photo', kind: 'image', title: '示例卫星', url: 'https://example.com/old.jpg',
      source: terra.source, license: 'allowed', caption: '另一台卫星，历史资料' }
    const direct: EditorialMedia = { ...archive, id: 'terra-photo', title: 'Terra 档案照',
      url: 'https://example.com/terra.jpg', caption: 'Terra 卫星' }
    const visualTaskIds = ['s1-v1']
    const identified = { ...earthShot, kind: 'image', purpose: '识别 Terra 卫星', visualTaskIds, mediaId: direct.id }
    const calls: string[] = []
    const initial = { ...identified, mediaId: auditFindsIssue ? direct.id : archive.id }
    const model = vi.fn(async (system: string, input: unknown) => {
      if (system.startsWith('你是萌宠联播的画面素材核对编辑')) return { assessments: [{ needId: 's1-v1', matches: [
        { id: archive.id, role: 'background', reason: '历史背景' }, { id: direct.id, role: 'direct', reason: '明确显示本报道的卫星' },
      ] }] }
      if (system.startsWith('你是萌宠联播的画面编辑')) return { stories: [{ sourceId: 's1', needs: [{
        purpose: '识别 Terra 卫星', critical: true, evidence: terra.summary,
      }] }] }
      if (system.startsWith('你是萌宠联播的串联单修订编辑')) {
        calls.push('repair')
        expect(input).toMatchObject({ targets: [{ shotIndex: 1, shot: { mediaId: initial.mediaId },
          requiredTasks: auditFindsIssue ? [] : [{ id: 's1-v1', candidateIds: [direct.id] }] }] })
        return { replacements: [{ shotIndex: 1, shot: auditFindsIssue ? identified : { ...identified, visualTaskIds: undefined } }] }
      }
      if (system.startsWith('你是萌宠联播的第二位审稿编辑')) {
        calls.push('review')
        expect(input).toMatchObject({ shots: [
          { text: earthShot.text, reason: earthShot.reason },
          { visualTaskIds, media: { title: direct.title } },
        ] })
        if (auditFindsIssue && calls.length === 1) return { approved: false, issues: [{ shotIndex: 1, reason: '明确图片的档案语境' }] }
        return { approved: true }
      }
      return { title: '地球观测', stories: [{ sourceId: 's1', shots: [earthShot, initial] }] }
    })
    const plan = await createEditorialPlan([terra], model, undefined, undefined, {
      inspect: async () => ({ source: terra.source, links: [], media: [archive, direct] }),
      search: async () => [],
      prepareMedia: async media => ({ status: 'ready', media }),
    })
    expect(calls).toEqual(auditFindsIssue ? ['review', 'repair', 'review'] : ['repair', 'review'])
    expect(plan?.shots).toEqual([{ ...earthShot, story: terra }, {
      ...earthShot, kind: 'image', purpose: identified.purpose, visualTaskIds, media: direct, story: terra,
    }])
    expect(plan?.visualSourcing).toMatchObject([{ needs: [{ id: 's1-v1', coverage: 'direct' }] }])
  })

  it('示意说明相同时依然按任务编号验证每项覆盖', async () => {
    const brief = '标注「示意」，展示卫星停止科学观测。'
    const model = (secondId?: string) => async (system: string) => {
      const first = { kind: 'animation', animationTaskId: 's1-v1' }
      const planned = secondId ? { ...earthShot, kind: 'animation', visuals: [first, { kind: 'animation', animationTaskId: secondId }] }
        : { ...earthShot, ...first, visualTaskIds: ['s1-v1', 's1-v2'] }
      if (system.startsWith('你是萌宠联播的画面编辑')) return { stories: [{ sourceId: 's1', needs: [
        { purpose: '解释观测停止', critical: true, evidence: terra.summary },
        { purpose: '展示设备停止采集', critical: true, evidence: terra.summary },
      ] }] }
      if (system.startsWith('你是萌宠联播的画面素材核对编辑')) return { assessments: [
        { needId: 's1-v1', matches: [] }, { needId: 's1-v2', matches: [] },
      ] }
      if (system.startsWith('你是萌宠联播的补材编辑')) return { gaps: [
        { needId: 's1-v1', animationBrief: brief }, { needId: 's1-v2', animationBrief: brief },
      ] }
      if (system.startsWith('你是萌宠联播的第二位审稿编辑')) return { approved: true }
      if (system.startsWith('你是萌宠联播的串联单修订编辑')) return { replacements: [{ shotIndex: 0, shot: planned }] }
      return { title: '地球观测', stories: [{ sourceId: 's1', shots: [planned] }] }
    }
    const tools = {
      inspect: async () => ({ source: terra.source, links: [], media: [] }),
      search: async () => [], prepareMedia: async () => ({ status: 'failed' as const }),
    }
    const plan = await createEditorialPlan([terra], model('s1-v2'), undefined, undefined, tools)
    expect(plan?.shots[0]).toMatchObject({
      visualTaskIds: ['s1-v1', 's1-v2'],
      visuals: ['s1-v1', 's1-v2'].map(animationTaskId => ({ kind: 'animation', animationBrief: brief, animationTaskId })),
    })
    expect(plan?.visualSourcing?.[0]?.needs.map(need => need.coverage)).toEqual(['illustration', 'illustration'])
    await expect(createEditorialPlan([terra], model('s2-v1'), undefined, undefined, tools)).rejects.toMatchObject({
      detail: { errorCode: 'planning-animation-task-invalid', field: 'stories[0].shots[0].visuals[1].animationTaskId' },
    })
    await expect(createEditorialPlan([terra], model(), undefined, undefined, tools)).rejects.toMatchObject({
      detail: { errorCode: 'visual-coverage-unmet', field: 'shots[0].visualTaskIds' },
    })
  })

  it.each([
    { editorialKey: 'same', errorCode: 'planning-sourced-duplicate-event', phase: 'final-rundown' },
    { editorialKey: 'other', errorCode: 'reviewer-duplicate-sourced-event', phase: 'independent-review' },
  ])('取材模式下保留独立核验边界，拒绝可能丢失镜头的合并 $phase', async ({ editorialKey, errorCode, phase }) => {
    const model = async (system: string) => {
      if (system.startsWith('你是萌宠联播的画面编辑')) return { stories: [
        { sourceId: 's1', needs: [] }, { sourceId: 's2', needs: [] },
      ] }
      if (system.startsWith('你是萌宠联播的第二位审稿编辑')) return { approved: true, sameEvent: true }
      return { title: '科学观测', stories: [
        { sourceId: 's1', eventKey: 'same', shots: [{ ...earthShot, evidence: [{ sourceId: 's1', excerptId: 'e1' }] }] },
        { sourceId: 's2', eventKey: editorialKey, shots: [{ ...earthShot, sourceIds: ['s2'], evidence: [{ sourceId: 's2', excerptId: 'e1' }] }] },
      ] }
    }
    await expect(createEditorialPlan([terra, voyager], model, undefined, { topic: '观测', mode: 'recent' }, {
      inspect: async source => ({ source, links: [], media: [] }),
      search: async () => [], prepareMedia: async () => ({ status: 'failed' }),
    })).rejects.toMatchObject({ detail: { phase, errorCode } })
  })

  it('第二条新闻多段缺少主播出镜且连续静图时，自动触发修订补回双主播交接', async () => {
    const terraPhoto: EditorialMedia = {
      id: 'terra-photo', kind: 'image', title: 'Terra 照片', url: 'https://example.com/terra.jpg',
      source: terra.source, license: 'allowed', caption: 'Terra 卫星照片',
    }
    const voyagerPhoto: EditorialMedia = {
      id: 'voyager-photo', kind: 'image', title: 'Voyager 照片', url: 'https://example.com/voyager.jpg',
      source: voyager.source, license: 'allowed', caption: 'Voyager 探测器照片',
    }
    const calls: string[] = []
    const model = vi.fn(async (system: string, input: unknown) => {
      if (system.startsWith('你是萌宠联播的画面编辑')) {
        return { stories: [
          { sourceId: 's1', needs: [{ purpose: '展示 Terra 卫星', modality: 'footage', critical: true, evidence: terra.summary }] },
          { sourceId: 's2', needs: [{ purpose: '展示旅行者一号', modality: 'footage', critical: true, evidence: voyager.summary }] },
        ] }
      }
      if (system.startsWith('你是萌宠联播的画面素材核对编辑')) {
        return { assessments: [
          { needId: 's1-v1', matches: [{ id: terraPhoto.id, role: 'direct', reason: '明确标注为 Terra 卫星' }] },
          { needId: 's2-v1', matches: [{ id: voyagerPhoto.id, role: 'direct', reason: '明确标注为旅行者一号' }] },
        ] }
      }
      if (system.startsWith('你是萌宠联播的串联单修订编辑')) {
        calls.push('repair')
        const targets = (input as { targets: { shotIndex: number }[] }).targets.map(item => item.shotIndex)
        expect(targets).toEqual([2, 3])
        return { replacements: [
          { shotIndex: 2, shot: { ...earthShot, speaker: 'cat', text: '再看深空，旅行者一号抵达一光日。', sourceIds: ['s2'], kind: 'anchor' } },
          { shotIndex: 3, shot: { ...earthShot, speaker: 'cat', text: '画面展示了旅行者一号探测器。', sourceIds: ['s2'], kind: 'image', mediaId: voyagerPhoto.id, visualTaskIds: ['s2-v1'] } },
        ] }
      }
      if (system.startsWith('你是萌宠联播的第二位审稿编辑')) {
        calls.push('review')
        return { approved: true, sameEvent: false }
      }
      // 初稿中第二条新闻两段全用 image，导致猫主播全程未出镜且连续三段静图
      return {
        title: '航天双讯',
        stories: [
          { sourceId: 's1', shots: [
            { ...earthShot, speaker: 'dog', kind: 'anchor' },
            { ...earthShot, speaker: 'dog', kind: 'image', mediaId: terraPhoto.id, visualTaskIds: ['s1-v1'] },
          ] },
          { sourceId: 's2', shots: [
            { ...earthShot, speaker: 'cat', sourceIds: ['s2'], kind: 'image', mediaId: voyagerPhoto.id, visualTaskIds: ['s2-v1'] },
            { ...earthShot, speaker: 'cat', sourceIds: ['s2'], kind: 'image', mediaId: voyagerPhoto.id },
          ] },
        ],
      }
    })
    const plan = await createEditorialPlan([terra, voyager], model, undefined, undefined, {
      inspect: async source => ({ source, links: [], media: source === terra.source ? [terraPhoto] : [voyagerPhoto] }),
      search: async () => [],
      prepareMedia: async media => ({ status: 'ready', media }),
    })
    expect(calls).toEqual(['repair', 'review'])
    expect(plan?.shots.map(shot => `${shot.speaker}:${shot.kind}`)).toEqual([
      'dog:anchor', 'dog:image', 'cat:anchor', 'cat:image',
    ])
  })
})

describe('文本采编服务', () => {
  it('以独立文本配置请求兼容接口并读取 JSON 结果', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: '{"stories":[]}' } }],
    }))
    const model = createEditorialModel({
      apiBase: 'https://relay.example.com/', apiKey: 'test-planner-credential', model: 'gemini-3.5-flash-lite',
    }, request)
    await expect(model('请编排节目', { candidates: [] })).resolves.toEqual({ stories: [] })
    expect(request).toHaveBeenCalledWith('https://relay.example.com/v1/chat/completions', expect.objectContaining({
      headers: { authorization: 'Bearer test-planner-credential', 'content-type': 'application/json' },
      method: 'POST',
      redirect: 'error',
    }))
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'gemini-3.5-flash-lite',
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: '请编排节目' }, { role: 'user', content: '{"candidates":[]}' }],
    })
  })

  it('兼容中转仅给有效 JSON 添加单层 Markdown 围栏', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: '\n```json\n{"stories":[]}\n```\n' } }],
    }))
    const model = createEditorialModel({ apiBase: 'https://relay.example.com/v1', apiKey: 'test', model: 'test' }, request)
    await expect(model('编排节目', {})).resolves.toEqual({ stories: [] })
  })

  it('临时服务故障最多重试两次，并返回恢复后的模型结果', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"stories":[]}' } }] }))
    const model = createEditorialModel({ apiBase: 'https://relay.example.com/v1', apiKey: 'test', model: 'test' }, request)
    await expect(model('编排节目', {})).resolves.toEqual({ stories: [] })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('服务拒绝请求时只报告状态并省略响应内容', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('remote secret value', { status: 401 }))
    const model = createEditorialModel({ apiBase: 'https://relay.example.com/v1', apiKey: 'test', model: 'test' }, request)
    await expect(model('编排节目', {})).rejects.toThrow(/^文本服务返回 HTTP 401。$/)
    expect(request).toHaveBeenCalledTimes(1)
  })
})
