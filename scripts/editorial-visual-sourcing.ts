import type { EditorialModel } from './editorial-model.ts'
import type { EditorialMedia, EditorialStory } from './editorial-plan.ts'
import type { EditorialSummaryCard } from './editorial-source-card.ts'
import { EditorialPlanningError, observeEditorialPlanning, type EditorialPlanningDiagnosticSink } from './editorial-topic-diagnostics.ts'
import { editorialXPostId } from './editorial-x.ts'
import {
  assessInstructions, distinctQuery, gapInstructions, link, linkedExcerptInstructions, normalizeSource,
  originalAssessmentInstructions, purposeInstructions, readGapActions, readMatches, record, sourcingStatus,
  storySelectionInstructions, taskResults, text, usable, visualChoices, xSourceLeads,
  type Attempt, type EditorialSourcingTools, type EditorialSourcingTrace, type Match, type Prepared,
  type SourcePage, type VisualModality, type WorkingNeed, type XLead,
} from './editorial-visual-sourcing-schema.ts'

export type { EditorialSourcingTools, EditorialSourcingTrace, VisualModality }

const maximumSearches = 2

/** 只有候选超过名额才先请求选题，画面编辑只接收通过校验的入选报道。 */
async function selectStorySources(stories: ReadonlyMap<string, EditorialStory>, limit: number, topic: unknown,
  model: EditorialModel, diagnostic?: EditorialPlanningDiagnosticSink) {
  const allowed = [...stories.keys()]
  if (allowed.length <= limit) return { ids: allowed, status: undefined }
  return observeEditorialPlanning('story-selection', diagnostic, async received => {
    const answer = record(await model(storySelectionInstructions, {
      topic, maximumStories: limit,
      stories: Array.from(stories, ([sourceId, story]) => ({ ...story, sourceId })),
    }))
    received()
    const invalid = (code: string, field: string): never => {
      throw new EditorialPlanningError('选题结果引用了不可用的新闻或超过本期名额。', {
        phase: 'story-selection', errorCode: code, field, allowedIds: allowed,
      })
    }
    if (!Array.isArray(answer?.sourceIds) || answer.sourceIds.length > limit) {
      return invalid('planning-field-invalid', 'sourceIds')
    }
    const selected = new Set<string>()
    for (const [index, id] of answer.sourceIds.entries()) {
      if (typeof id !== 'string' || !stories.has(id) || selected.has(id)) {
        return invalid('planning-source-not-permitted', `sourceIds[${index}]`)
      }
      selected.add(id)
    }
    return { ids: [...selected], status: answer.status === 'unverified' ? answer.status : undefined }
  })
}

/** 先核对说明支持画面任务，再从已登记的候选准备实际文件。 */
async function assessCandidates(model: EditorialModel, need: WorkingNeed, candidates: EditorialMedia[], diagnostic?: EditorialPlanningDiagnosticSink) {
  if (!candidates.length) return []
  return observeEditorialPlanning('candidate-assessment', diagnostic, async received => {
    const response = record(await model(assessInstructions, {
      purpose: need.purpose, ...(need.modality && { modality: need.modality }), evidence: need.evidence, candidates,
    }))
    received()
    return readMatches(response?.matches, candidates, 'matches', false, { allowDirectImage: need.modality !== 'animation' })
  }).catch(() => undefined)
}

/** 只允许逐字可核的摘录，保持服务失败和证据不足的不同状态。 */
function readLinkedExcerpt(model: EditorialModel, input: { purpose: string; source: string; title?: string; originalText: string },
  diagnostic?: EditorialPlanningDiagnosticSink) {
  return observeEditorialPlanning('linked-excerpt', diagnostic, async received => {
    const response = record(await model(linkedExcerptInstructions, input))
    received()
    const excerpt = text(response?.excerpt, 280)
    if (excerpt && input.originalText.includes(excerpt)) return excerpt
    throw new EditorialPlanningError('无法核实关联原文的逐字摘录。', {
      phase: 'linked-excerpt', errorCode: 'planning-linked-excerpt-invalid', field: 'excerpt',
    })
  }).catch(error => error instanceof EditorialPlanningError && error.detail.errorCode === 'planning-linked-excerpt-invalid' ? undefined : null)
}

async function readPage(inspect: EditorialSourcingTools['inspect'], address: string) {
  if (!link(address)) return
  return inspect(address).catch(() => undefined)
}

/** 只把实际准备成功的媒体加入终稿候选，并分别记录直接匹配和背景素材。 */
async function prepareCandidate(tools: EditorialSourcingTools, prepared: Map<string, EditorialMedia>,
  need: WorkingNeed, checked: Set<string>, { asset, role, reason }: Match) {
  if (checked.has(asset.id)) return
  checked.add(asset.id)
  const purpose = role === 'direct' ? need.purpose : '作为背景资料：' + reason
  const output = await tools.prepareMedia(asset, purpose).catch((): Prepared => ({ status: 'failed' }))
  const ready = output.status === 'ready' && output.media.kind === asset.kind &&
    output.media.source === asset.source && usable([output.media]).length
  const failure = output.status !== 'ready' ? text(output.reason, 200) : undefined
  need.attempts.push({
    action: 'media', source: asset.source, role, status: ready ? 'ready' : output.status === 'pending' ? 'pending' : 'failed',
    reason: ready ? reason : failure ?? (output.status === 'pending' ? '画面依据或剪辑范围待核。' : '未能准备可用的媒体文件。'),
  })
  if (output.status === 'ready' && ready) {
    prepared.set(output.media.id, output.media)
    const ids = role === 'direct' ? need.candidateIds : need.backgroundIds
    if (!ids.includes(output.media.id)) ids.push(output.media.id)
  }
}

/** 逐条新闻从原文出发，有明确缺口才访问链接或补搜，保存结果供终稿和草稿复核。 */
export async function collectVisualSourcing(
  stories: ReadonlyMap<string, EditorialStory>,
  model: EditorialModel,
  tools: EditorialSourcingTools,
  options?: { topic?: unknown; primarySources?: readonly string[]; limit?: number },
  diagnostic?: EditorialPlanningDiagnosticSink,
) {
  const primary = new Set(options?.primarySources)
  const eligible = primary.size ? new Map([...stories].filter(([, story]) => primary.has(story.source))) : stories
  const selected = await selectStorySources(eligible, options?.limit ?? 2, options?.topic, model, diagnostic)
  const originals = await Promise.all(selected.ids.map(async sourceId => {
    const story = eligible.get(sourceId)!
    const original = await readPage(tools.inspect, story.source)
    const primaryLinks = (original?.links ?? []).filter(item => link(item.url) && item.url !== story.source).slice(0, 12)
    const links = primaryLinks.map((item, index) => ({ ...item, id: 'l' + (index + 1) }))
    const originalText = original?.text && normalizeSource(original.text).slice(0, 2400)
    return [sourceId, { story, original, originalText, links, media: usable(original?.media ?? []) }] as const
  }))
  const groups = new Map(originals)
  const { response, decisions } = groups.size ? await observeEditorialPlanning('visual-needs', diagnostic, async received => {
    const response = await model(purposeInstructions, {
      topic: options?.topic, maximumStories: options?.limit ?? 2,
      stories: originals.map(([sourceId, { story, originalText }]) => ({
        ...story, sourceId, summary: normalizeSource(story.summary), originalText,
      })),
    })
    received()
    return { response, decisions: visualChoices(response, groups, options?.limit ?? 2) }
  }) : { response: undefined, decisions: [] }
  const work = decisions.map(({ sourceId, needs }) => {
    const original = groups.get(sourceId)!
    const tasks = needs.map(need => {
      const attempt: Attempt = {
        action: 'original', source: original.story.source, count: original.media.length,
        status: sourcingStatus(!!original.original, original.media.length),
      }
      const view: WorkingNeed = { ...need, attempts: [attempt], candidateIds: [], backgroundIds: [] }
      return { view, checked: new Set<string>() }
    })
    return { sourceId, original, tasks, prepared: new Map<string, EditorialMedia>() }
  })
  // 信息图卡任务直接进入图卡制作阶段，不被原文或论文静态图短路；其余任务先核对原文素材。
  const assessmentInput = work.flatMap(({ sourceId, original, tasks }) => tasks
    .filter(({ view }) => view.modality !== 'card')
    .map(({ view }) => ({
      sourceId, needId: view.id, purpose: view.purpose, ...(view.modality && { modality: view.modality }),
      evidence: view.evidence, candidates: original.media,
    })))
  const assessments = assessmentInput.length ? await observeEditorialPlanning('candidate-assessment', diagnostic, async received => {
    const response = await model(originalAssessmentInstructions, { tasks: assessmentInput })
    received()
    const answers = taskResults(response, assessmentInput, 'assessments')
    return new Map(assessmentInput.map(task => {
      const { item, index } = answers.get(task.needId)!
      return [task.needId, readMatches(item.matches, task.candidates, `assessments[${index}].matches`, true, {
        allowDirectImage: task.modality !== 'animation',
      })]
    }))
  }) : new Map<string, Match[]>()
  for (const { tasks, prepared } of work) {
    for (const { view, checked } of tasks) {
      for (const match of assessments.get(view.id) ?? []) await prepareCandidate(tools, prepared, view, checked, match)
    }
  }
  const gapInput = work.flatMap(({ sourceId, original, tasks }) => tasks
    .filter(({ view }) => (view.critical || view.modality === 'card' || view.modality === 'animation') && !view.candidateIds.length)
    .map(({ view }) => ({
      sourceId, needId: view.id, purpose: view.purpose, modality: view.modality ?? 'footage',
      evidence: view.evidence, backgroundIds: view.backgroundIds,
      sourceTitle: original.story.title, links: original.links.map(({ id, label }) => ({ id, label })),
    })))
  const gaps = gapInput.length ? await observeEditorialPlanning('visual-gap-actions', diagnostic, async received => {
    const response = await model(gapInstructions, { gaps: gapInput })
    received()
    return taskResults(response, gapInput, 'gaps')
  }) : new Map<string, { item: Record<string, unknown> }>()

  const traces: EditorialSourcingTrace[] = []
  const media = new Map<string, ReadonlyMap<string, EditorialMedia>>()
  const socialLeads: { sourceId: string; source: string; posts: XLead[] }[] = []
  for (const { sourceId, original, tasks, prepared } of work) {
    const queries = new Set<string>()
    const linked = new Map<string, Awaited<ReturnType<typeof inspectLinked>>>()
    for (const { view, checked } of tasks) {
      const gap = gaps.get(view.id)
      if (!gap) continue
      const actions = readGapActions(gap.item)
      const assess = async (candidates: EditorialMedia[]) => {
        const unchecked = candidates.filter(candidate => !checked.has(candidate.id))
        const matches = await assessCandidates(model, view, unchecked, diagnostic)
        if (!matches) view.attempts.push({ action: 'media', status: 'failed', reason: '未能核对候选画面。' })
        if (matches?.length === 0 && unchecked.length) view.attempts.push({ action: 'media', status: 'empty', reason: '候选资料不能证实需要展示的对象或动作。' })
        for (const match of matches ?? []) await prepareCandidate(tools, prepared, view, checked, match)
      }
      const prepareExcerptCard = async (source: EditorialStory, excerpt: string, summary?: EditorialSummaryCard) => {
        if (!tools.prepareCard) return
        const call = summary ? tools.prepareCard(source, excerpt, summary) : tools.prepareCard(source, excerpt)
        const output = await call.catch((): Prepared => ({ status: 'failed' }))
        const ready = output.status === 'ready' && output.media.kind === 'image' && usable([output.media]).length
        const reason = output.status !== 'ready' ? text(output.reason, 200) : undefined
        view.attempts.push({ action: 'card', source: source.source,
          status: ready ? 'ready' : output.status === 'pending' ? 'pending' : 'failed', ...(reason && { reason }) })
        if (output.status === 'ready' && ready) {
          prepared.set(output.media.id, output.media)
          if (!view.candidateIds.includes(output.media.id)) view.candidateIds.push(output.media.id)
        }
      }
      // 示意动画任务拿到基于原文的示意方案后直接采纳，避免再顺着论文链接抓静态多面板图。
      if (view.modality === 'animation' && actions.animationBrief) {
        view.animationBrief = actions.animationBrief
        continue
      }
      // 图卡任务优先用已核实的原文摘录直接制作中文要点/数据图卡，不再被外部静态图短路。
      if (view.modality === 'card' && actions.excerpt) {
        if (!original.story.summary.includes(actions.excerpt) && !original.original?.text?.includes(actions.excerpt)) {
          view.attempts.push({ action: 'card', source: original.story.source, status: 'pending', reason: '未能在所查原文中核实摘录。' })
        } else {
          await prepareExcerptCard(original.story, actions.excerpt, actions.card)
        }
      }
      for (const id of actions.linkedIds) {
        const reference = original.links.find(item => item.id === id)
        if (view.candidateIds.length || !reference || (linked.size >= 2 && !linked.has(id))) continue
        if (!linked.has(id)) {
          const result = await inspectLinked(tools, reference.url)
          linked.set(id, result)
          if (result.posts?.length) socialLeads.push({ sourceId, source: reference.url, posts: result.posts })
        }
        const result = linked.get(id)!
        view.attempts.push(result.attempt)
        if (view.modality !== 'card' || actions.cardLinkId !== id) await assess(result.candidates)
      }
      const linkedCard = actions.cardLinkId && actions.linkedIds.includes(actions.cardLinkId) ? linked.get(actions.cardLinkId) : undefined
      if (!view.candidateIds.length && linkedCard && tools.prepareCard) {
        const page = linkedCard.page
        const url = page && link(page.source) ? URL.parse(page.source) : undefined
        const originalText = page?.text?.slice(0, 4800)
        const excerpt = url && originalText ? await readLinkedExcerpt(model, {
          purpose: view.purpose, source: url.href, title: page?.title, originalText,
        }, diagnostic) : undefined
        if (url && originalText && excerpt) {
          await prepareExcerptCard({
            source: url.href, title: text(page?.title, 180) ?? url.hostname,
            summary: page?.text ?? originalText, published: text(page?.published, 40) ?? '',
          }, excerpt, actions.card)
        } else {
          view.attempts.push({ action: 'card', source: url?.href ?? linkedCard.attempt.source,
            status: excerpt === null ? 'failed' : 'pending',
            reason: excerpt === null ? '未能核对关联原文的摘录。' : '未能在关联原文中核实适用的逐字摘录。' })
        }
      }
      // 非图卡任务先尝试全网补搜实拍，确实没有合适实拍时再回退制作中文图卡或采纳 2D 示意动画，避免兜底图卡提前短路搜索。
      for (const { query, reason } of actions.searches) {
        if (view.candidateIds.length || queries.size >= maximumSearches) break
        const key = distinctQuery(query)
        if (queries.has(key)) continue
        queries.add(key)
        const candidates = await tools.search(query, original.story).then(usable).catch(() => undefined)
        view.attempts.push({ action: 'search', query, reason, status: sourcingStatus(!!candidates, candidates?.length ?? 0), count: candidates?.length })
        if (candidates) await assess(candidates)
      }
      if (!view.candidateIds.length && actions.excerpt && view.modality !== 'card') {
        if (!original.story.summary.includes(actions.excerpt) && !original.original?.text?.includes(actions.excerpt)) {
          view.attempts.push({ action: 'card', source: original.story.source, status: 'pending', reason: '未能在所查原文中核实摘录。' })
        } else {
          await prepareExcerptCard(original.story, actions.excerpt, actions.card)
        }
      }
      if (!view.candidateIds.length && actions.animationBrief) view.animationBrief = actions.animationBrief
    }
    traces.push({
      sourceId, source: original.story.source, title: original.story.title, needs: tasks.map(({ view }) => view), chosenIds: [],
    })
    media.set(sourceId, prepared)
  }
  return { traces, media, socialLeads, status: record(response)?.status ?? selected.status }
}

/** 只读原文登记的明确链接，仅公开 X 帖文路由到 X 核查器，避免作者主页误报错。 */
async function inspectLinked(tools: EditorialSourcingTools, url: string): Promise<{ attempt: Attempt; candidates: EditorialMedia[]; posts?: XLead[]; page?: SourcePage }> {
  if (editorialXPostId(url)) {
    if (!tools.readX) {
      return {
        attempt: { action: 'x', source: url, count: 0, status: 'pending', reason: '未配置 X 帖文核查服务。' },
        candidates: [],
        posts: [],
      }
    }
    const result = await tools.readX(url).catch(() => undefined)
    const candidates = usable(result?.media ?? [])
    return {
      attempt: { action: 'x', source: url, count: candidates.length,
        status: !result ? 'failed' : result.coverage.original === 'failed' ? 'pending' : 'ready',
        ...(result && { coverage: result.coverage }) },
      candidates,
      posts: xSourceLeads(result?.posts ?? []),
    }
  }
  const page = await readPage(tools.inspect, url)
  const candidates = usable(page?.media ?? [])
  return { attempt: { action: 'linked', source: url, count: candidates.length, status: sourcingStatus(!!page, candidates.length) }, candidates, page }
}
