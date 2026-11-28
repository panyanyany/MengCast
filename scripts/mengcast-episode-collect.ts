import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { discoverEditorialMedia, parseSearchProvider } from './editorial-discovery.ts'
import { createEditorialModel } from './editorial-model.ts'
import { createEditorialPlan, type EditorialDiscovery, type EditorialMedia, type EditorialPlan, type EditorialStory } from './editorial-plan.ts'
import { EditorialPlanningError, type EditorialPlanningDiagnostic, type TopicDiagnosticSink, type TopicDiagnosticStage } from './editorial-topic-diagnostics.ts'
import { searchTopicNews } from './editorial-topic-news.ts'
import { createTopicPlan, TopicCollectionError, type TopicCriteria, type TopicInput, type TopicCollectionErrorCode, type TopicResearch, type TopicResearchOptions } from './editorial-topic-plan.ts'
import { createEditorialWorkbenchVisual, type EditorialProviderAttempt, type EditorialSourceInspector, type parseEditorialTextFallbacks } from './editorial-workbench-visual.ts'
import { logWorkbenchStep, type WorkbenchDiagnostic } from './mengcast-diagnostics.ts'
import { EpisodeError, orderedVisuals, remote, type Episode, type EpisodeSettings, type Shot, type Stage, type StoredVisual } from './mengcast-episode-production.ts'

export type EpisodeActivity = {
  stage: Stage; index?: number; error?: string; phase?: TopicDiagnosticStage; topicCriteria?: TopicInput
  code?: TopicCollectionErrorCode; diagnostic?: WorkbenchDiagnostic
}

export type EpisodeCollectContext = {
  directory: string
  episodePath: string
  settings: EpisodeSettings
  text: { apiBase: string; apiKey: string; model: string }
  textFallbacks: ReturnType<typeof parseEditorialTextFallbacks>
  search?: { provider: 'brave' | 'scrappa'; apiKey: string }
  topic?: TopicInput
  continuation?: TopicResearchOptions['continuation']
  resumeResearch?: TopicResearch
  sourcingDisabled: boolean
  inspectSource?: EditorialSourceInspector
  collectFeeds?: TopicResearchOptions['collectFeeds']
  discover: typeof discoverEditorialMedia
  topicSearch: typeof searchTopicNews
  cacheMedia: (item: EditorialMedia) => Promise<string | undefined>
  getEpisode: () => Episode | undefined
  setEpisode: (next: Episode) => void
  getResearch: () => TopicResearch | undefined
  getActivity: () => EpisodeActivity | undefined
  persistResearch: (trace?: TopicResearch) => Promise<void>
  saveRundown: (path: string, value: Episode) => Promise<void>
  reportPlanning: (diagnostic: EditorialPlanningDiagnostic) => void
  logProviderAttempt: (operation: 'text' | 'search' | 'x' | 'vision', event: EditorialProviderAttempt) => void
  queueVisual: (shot: Shot, visual: StoredVisual, index: number, visualIndex: number) => void
}

/** 指纹只取编辑决定，预览文件及处理状态不会使相同编排失效。 */
function visualFingerprint(visuals: readonly StoredVisual[] | undefined) {
  return visuals && visuals.length > 1
    ? visuals.map(({ kind, media, animationBrief, animationTaskId }) => ({ kind, media, animationBrief, animationTaskId })) : undefined
}

/** 校验工作台设置与 RSS 条目链接，只接受无凭据和片段的 HTTPS 地址。 */
export function publicUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 320 || /\s/.test(value)) return undefined
  const url = URL.parse(value)
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.hash) return url.href
  return undefined
}

function plain(html: string): string {
  const nodeText = (node: DefaultTreeAdapterTypes.Node): string => {
    if ('value' in node) return node.value
    if ('childNodes' in node) return node.childNodes.map(nodeText).join(' ')
    return ''
  }
  return nodeText(parseFragment(html)).replace(/\s+/g, ' ').trim()
}

/** 归并 RSS 中指向同一原文的条目，标题和摘要保留为模型可引用的证据。 */
export function parseRss(xml: string): EditorialStory[] {
  const stories = new Map<string, EditorialStory>()
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const field = (name: string) => {
      const raw = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(match[1])?.[1] ?? ''
      return plain(raw.replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/, '$1'))
    }
    const source = publicUrl(field('link'))
    const title = field('title').slice(0, 160)
    const summary = field('description').slice(0, 1600)
    const date = Date.parse(field('pubDate'))
    if (source && title && summary && Number.isFinite(date) && !stories.has(source)) {
      stories.set(source, { source, title, summary, published: new Date(date).toISOString() })
    }
  }
  return [...stories.values()].sort((a, b) => b.published.localeCompare(a.published)).slice(0, 8)
}

/** 执行单次专题或 RSS 采集，装配新草稿、落盘调研并清理未入选的临时预览文件。 */
export async function collectEpisodeDraft(ctx: EpisodeCollectContext) {
  const { directory, episodePath, settings, text, textFallbacks, search, topic, continuation, resumeResearch } = ctx
  const activity = ctx.getActivity()
  if (topic && activity) activity.topicCriteria = topic
  if (ctx.getEpisode()?.shots.some(shot => shot.pending)) throw new EpisodeError('请先恢复待完成的主播镜头。', 'pending-host-shot')
  if (!parseSearchProvider(process.env.SEARCH_PROVIDER)) throw new EpisodeError('全网搜索服务商配置无效。', 'search-config-invalid')
  const previews = new Map<string, Promise<string | undefined>>()
  const originalPreviews = new Map<string, string>()
  const retained = new Set<string>()
  const discoveries: Promise<unknown>[] = []
  try {
    const cachedMedia = (item: EditorialMedia) => {
      const cached = previews.get(item.id)
      if (cached) return cached
      const next = ctx.cacheMedia(item)
      previews.set(item.id, next)
      return next
    }
    const sourcing = ctx.sourcingDisabled ? undefined : createEditorialWorkbenchVisual({
      directory, search, braveKey: process.env.BRAVE_SEARCH_API_KEY, inspect: ctx.inspectSource, discover: ctx.discover,
      vision: [
        ...(process.env.MENGCAST_TEXT_VISION === '1' ? [text] : []),
        ...textFallbacks.filter(provider => provider.vision === true),
      ],
      cache: cachedMedia,
      register(id, filename, original) {
        previews.set(id, Promise.resolve(filename))
        if (original) originalPreviews.set(id, original)
      },
      onAttempt: ctx.logProviderAttempt,
    })
    const findMedia: EditorialDiscovery | undefined = !sourcing && search
      ? query => {
        const lookup = (async () => {
          const candidates = await ctx.discover(query, search).catch(() => {
            throw new EpisodeError('全网素材补查失败。请检查搜索配置后重试。')
          })
          // 过滤失效与不支持的候选后才交给模型。每次补查最多下载四项。
          const available = await Promise.all(candidates.filter(item => item.license !== 'prohibited').slice(0, 4)
            .map(async item => await cachedMedia(item) ? item : undefined))
          return available.filter(item => item !== undefined)
        })()
        discoveries.push(lookup)
        return lookup
      } : undefined
    const model = createEditorialModel(text, undefined, {
      fallbacks: textFallbacks, onAttempt: event => ctx.logProviderAttempt('text', event),
    })
    let plan: EditorialPlan | undefined
    let topicCriteria: TopicCriteria | undefined
    let collectedResearch: TopicResearch | undefined
    if (topic && search) {
      const diagnostic: TopicDiagnosticSink = event => {
        const { stage, phase, result, stepId, errorCode, field, allowedIds, elapsedMs, status, provider, index,
          candidates, accepted, attempt, attemptFinished, bytes, limitBytes, sizeSource } = event
        const current = ctx.getActivity()
        if (current) {
          current.phase = stage
          if (current.diagnostic) {
            current.diagnostic = { runId: current.diagnostic.runId, phase: phase ?? stage, code: errorCode ?? 'run-started', field }
          }
        }
        void logWorkbenchStep({ stage, phase: phase ?? stage, stepId, result, code: errorCode, field, allowedIds, elapsedMs,
          status, provider, index, candidates, accepted, attempt, bytes, limitBytes, sizeSource }, attemptFinished)
      }
      const output = await createTopicPlan(topic, model, input => ctx.topicSearch(input, { apiKey: search.apiKey }, undefined, diagnostic),
        findMedia, undefined, diagnostic, { feeds: settings.researchFeeds, collectFeeds: ctx.collectFeeds, continuation, resumeResearch }, sourcing)
      const { topic: keyword, mode, from, to } = output
      topicCriteria = { topic: keyword, mode, from, to }
      collectedResearch = output.research
      plan = output
    } else {
      // 留空主题时继续从已配置的 RSS 资讯源选题。
      const feed = await remote(settings.feed, '资讯源')
      const xml = await feed.text()
      if (xml.length > 2_000_000) throw new EpisodeError('资讯源体积超过当前采集上限。', 'feed-too-large')
      plan = await createEditorialPlan(parseRss(xml), model, findMedia, undefined, sourcing, ctx.reportPlanning).catch(error => {
        if (error instanceof EpisodeError || error instanceof EditorialPlanningError) throw error
        throw new EpisodeError('没有收到可用的声画计划。请检查文本服务后重试。', 'planning-failed')
      })
    }
    if (!plan?.stories.length) throw new EpisodeError('本次未选到可播新闻。', 'no-results')
    const previous = ctx.getEpisode()
    const fingerprint = { title: plan.title, stories: plan.stories, sources: plan.sources, topicCriteria, shots: plan.shots }
    const previousFingerprint = previous && {
      title: previous.title, stories: previous.stories, sources: previous.sources, topicCriteria: previous.topicCriteria,
      shots: previous.shots.map(shot => ({
        speaker: shot.speaker, text: shot.text, purpose: shot.purpose, reason: shot.reason,
        sourceIds: shot.sourceIds, story: shot.story, sectionTitle: shot.sectionTitle,
        adoptionReason: shot.adoptionReason, positionReason: shot.positionReason, evidence: shot.evidence,
        visualTaskIds: shot.visualTaskIds, visualFallbackReason: shot.visualFallbackReason,
        kind: shot.kind, media: shot.media, animationBrief: shot.animationBrief, animationTaskId: shot.animationTaskId,
        visuals: visualFingerprint(shot.visuals),
      })),
    }
    if (collectedResearch) await ctx.persistResearch(collectedResearch)
    if (previous && JSON.stringify(fingerprint) === JSON.stringify(previousFingerprint)) {
      if (collectedResearch || plan.visualSourcing) {
        const updated = { ...previous, ...(collectedResearch && { research: collectedResearch }),
          ...(plan.visualSourcing && { visualSourcing: plan.visualSourcing }) }
        await ctx.saveRundown(episodePath, updated)
        ctx.setEpisode(updated)
      }
      if (!topic && ctx.getResearch()) await ctx.persistResearch()
      return
    }
    const next: Episode = {
      ...fingerprint, id: randomUUID(), story: plan.stories[0], previousVideo: previous?.video ?? previous?.previousVideo,
      ...(collectedResearch ? { research: collectedResearch } : {}),
      ...(plan.visualSourcing && { visualSourcing: plan.visualSourcing }),
      shots: await Promise.all(plan.shots.map(async shot => {
        const visuals: StoredVisual[] | undefined = shot.kind === 'anchor' ? undefined : await Promise.all((shot.visuals ?? [shot]).map(async visual => {
          const { kind, media, animationBrief, animationTaskId } = visual
          if (kind === 'animation') return { kind, animationBrief, animationTaskId, previewStatus: 'preparing' as const }
          const preview = media ? await previews.get(media.id) : undefined
          const originalPreview = media && originalPreviews.get(media.id)
          return { kind, media, preview, originalPreview, previewStatus: preview ? 'ready' as const : 'failed' as const,
            ...(!preview ? { previewError: '没有可用的素材预览。' } : {}) }
        }))
        return { ...shot, name: shot.speaker === 'dog' ? '狗主播' : '猫主播', preview: visuals?.[0].preview, visuals }
      })),
    }
    if (previous) await ctx.saveRundown(join(directory, `episode-${previous.id}.json`), previous)
    await ctx.saveRundown(episodePath, next)
    ctx.setEpisode(next)
    for (const shot of next.shots) for (const visual of orderedVisuals(shot)) {
      if (visual.preview) retained.add(visual.preview)
      if (visual.originalPreview) retained.add(visual.originalPreview)
    }
    // 无主题稿件成功落盘后，才清除已不相干的主题调研。
    if (!topic && ctx.getResearch()) await ctx.persistResearch()
    for (const [index, shot] of next.shots.entries()) {
      for (const [visualIndex, visual] of (shot.visuals ?? []).entries()) {
        if (visual.previewStatus === 'preparing') ctx.queueVisual(shot, visual, index, visualIndex)
      }
    }
  } catch (error) {
    if (error instanceof TopicCollectionError && error.research) await ctx.persistResearch(error.research)
    throw error
  } finally {
    await Promise.allSettled(discoveries)
    await Promise.allSettled([...previews.values()].map(async pending => {
      const file = await pending
      if (file && !retained.has(file)) await rm(join(directory, file), { force: true })
    }))
  }
}
