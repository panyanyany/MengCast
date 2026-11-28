import type { EditorialModel } from './editorial-model.ts'
import type { EditorialPlan, EditorialStory } from './editorial-plan.ts'
import { defaultResearchFeeds, collectResearchFeeds, type ResearchFeed } from './editorial-research-feeds.ts'
import { continueTopicInquiry, researchEvidence, researchTopicInquiry, type ResearchInquiry } from './editorial-research-inquiry.ts'
import type { TopicCriteria, TopicSearch } from './editorial-topic-plan.ts'
import type { TopicNewsResult } from './editorial-topic-news.ts'
import type { TopicDiagnosticSink } from './editorial-topic-diagnostics.ts'

export type ResearchStrategy = 'feeds' | 'event'
export type ResearchDecision = { index: number; sourceIds: string[]; reason: string; adoptionReason: string; positionReason: string }
type DeferredResearchSource = { sourceId: string; reason: 'not-selected' | 'outside-editorial-limit' | 'rundown-unavailable' }

export type TopicResearch = ResearchInquiry & {
  criteria: TopicCriteria
  strategy: ResearchStrategy
  initial: { status: 'completed' | 'partial' | 'failed'; candidates: number; checked: number }
  decisions: ResearchDecision[]
  deferred: DeferredResearchSource[]
}
export type TopicResearchOptions = {
  feeds?: readonly ResearchFeed[]
  collectFeeds?: typeof collectResearchFeeds
  continuation?: { research: TopicResearch; questionId: string }
  // 编排或修订失败后直接复用已核验的调研原文，跳过重复的主题分析、搜索和抓文。
  resumeResearch?: TopicResearch
}

/** 明显的栏目标记依靠预设，不让模型把这种输入变回一个普通关键词。 */
export function presetTopic(topic: string) {
  const normalized = topic.normalize('NFKC').trim().replace(/[\s，。？!！?]/gu, '')
  return /^(?:(?:最近|近期|最新|今日|今天|本周)(?:(?:的)|(?:一周|七天|7天|三天))*)?(?:科技(?:类|领域)?|技术|人工智能|AI|芯片|半导体|消费电子|科研与航天)(?:的)?(?:新闻|资讯|动态|简报)?$/iu.test(normalized) ||
    /^(?:(?:recent|latest|today'?s)\s+)?(?:technology|tech|ai|semiconductor)\s+(?:news|headlines)$/iu.test(topic.trim())
}

/** 当前只有科技栏目预设，未覆盖的栏目不能沿用这些来源。 */
export function hasResearchFeedPreset(topic: string) {
  return /科技|技术|人工智能|芯片|半导体|电子|科研|航天|科学|互联网|数码|软件|机器人|计算机|\b(?:tech(?:nology)?|technological|ai|semiconductors?|science|space|software|computing|robotics)\b/iu.test(topic.normalize('NFKC'))
}

/** 即使没取得正文，也保留可展示的首轮状态。 */
export function emptyTopicResearch(criteria: TopicCriteria, strategy: ResearchStrategy, completed?: TopicNewsResult): TopicResearch {
  return {
    criteria, strategy, sources: [], questions: [], decisions: [], deferred: [],
    initial: {
      status: !completed ? 'failed' : completed.incomplete ? 'partial' : 'completed',
      candidates: completed?.leads ?? 0,
      checked: completed?.stories.length ?? 0,
    },
  }
}

/** 按已选方向取得首轮材料，宽主题沿用工作台登记或公开预设的可信来源。 */
export async function firstResearchSearch(
  strategy: ResearchStrategy,
  criteria: TopicCriteria,
  queries: string[],
  search: TopicSearch,
  options: TopicResearchOptions,
  diagnostic?: TopicDiagnosticSink,
) {
  if (strategy === 'feeds') {
    const { from, to } = criteria
    return (options.collectFeeds ?? collectResearchFeeds)({ from, to }, options.feeds ?? defaultResearchFeeds, undefined, diagnostic)
  }
  return search({ mode: criteria.mode, from: criteria.from, to: criteria.to, queries })
}

/** 具体事件只运行一次自动补查，栏目内容以首轮核验为准。 */
export async function collectTopicResearch(
  criteria: TopicCriteria,
  strategy: ResearchStrategy,
  result: TopicNewsResult,
  stories: EditorialStory[],
  model: EditorialModel,
  search: TopicSearch,
): Promise<TopicResearch> {
  const trace = emptyTopicResearch(criteria, strategy, { ...result, stories })
  if (strategy === 'event' && stories.length) {
    return { ...trace, ...await researchTopicInquiry({ criteria, stories, model, search }) }
  }
  return { ...trace, sources: stories.map((story, index) => ({ id: 'r' + (index + 1), story, stage: 'initial' })) }
}

/** 指名续查只更新选中的问题，不重复分类或启动自动补查。 */
export async function continueTopicResearch(options: NonNullable<TopicResearchOptions['continuation']>, model: EditorialModel, search: TopicSearch) {
  const { research, questionId } = options
  if (research.strategy !== 'event') return
  const inquiry = await continueTopicInquiry({ criteria: research.criteria, research, questionId, model, search })
  return inquiry && { ...research, ...inquiry, decisions: [], deferred: [] }
}

/** 为已经证实的补查保留席位，同时保留首轮的主要线索。 */
export function topicResearchStories(research: TopicResearch) {
  const evidence = researchEvidence(research)
  const initialUrls = new Set(research.sources.filter(source => source.stage === 'initial').map(source => source.story.source))
  const initial = evidence.filter(story => initialUrls.has(story.source))
  const followups = evidence.filter(story => !initialUrls.has(story.source)).slice(0, 4)
  return [...initial.slice(0, 8 - followups.length), ...followups]
}

/** 以最终播出的引用区分采用与暂缓，引用编号在继续调研时不变。 */
export function recordResearchDecisions(research: TopicResearch, plan?: EditorialPlan): TopicResearch {
  const byUrl = new Map(research.sources.map(({ id, story }) => [story.source, id]))
  const planSources = new Map(plan?.sources.map(({ id, story }) => [id, byUrl.get(story.source)]))
  const decisions = plan?.shots.map(({ sourceIds, reason, adoptionReason, positionReason }, index) => {
    if (!adoptionReason || !positionReason) throw new Error('串联单缺少采用或顺序依据。')
    return { index, sourceIds: sourceIds.map(id => planSources.get(id)).filter(id => id !== undefined), reason, adoptionReason, positionReason }
  }) ?? []
  const cited = new Set(decisions.flatMap(({ sourceIds }) => sourceIds))
  const considered = new Set(topicResearchStories(research).map(story => story.source))
  const deferred = researchEvidence(research).flatMap<DeferredResearchSource>(story => {
    const sourceId = byUrl.get(story.source)
    if (!sourceId || cited.has(sourceId)) return []
    const reason = !plan ? 'rundown-unavailable' : considered.has(story.source) ? 'not-selected' : 'outside-editorial-limit'
    return [{ sourceId, reason }]
  })
  return { ...research, decisions, deferred }
}
