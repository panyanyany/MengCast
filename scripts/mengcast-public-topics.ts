import { randomUUID } from 'node:crypto'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie, setCookie } from 'hono/cookie'
import { createEditorialModel } from './editorial-model.ts'
import type { EditorialStory } from './editorial-plan.ts'
import { searchTopicNews } from './editorial-topic-news.ts'
import { createTopicPlan, parseTopicInput, TopicCollectionError, type TopicCriteria, type TopicInput, type TopicPlan, type TopicResearch, type TopicResearchOptions } from './editorial-topic-plan.ts'
import type { TopicDiagnostic, TopicDiagnosticSink, TopicDiagnosticStage } from './editorial-topic-diagnostics.ts'

const endpoint = '/api/public/topics'
const sessionCookie = 'mengcast_topic_session'
const lifetime = 30 * 60 * 1000
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
type PublicEpisode = ReturnType<typeof publicEpisode>
type TopicActivity = { stage: 'collect'; phase?: TopicDiagnosticStage; error?: string; code?: string; topicCriteria?: TopicCriteria }
type TopicJob = {
  owner: string
  expires: number
  running: boolean
  episode?: PublicEpisode
  activity?: TopicActivity
  topicCriteria?: TopicCriteria
  research?: TopicResearch
  continuations?: Map<string, string>
}
type Continuation = NonNullable<TopicResearchOptions['continuation']>
type PublicTopicsOptions = {
  origin: string
  collect?: (input: TopicInput, diagnostic: TopicDiagnosticSink, continuation?: Continuation) => Promise<TopicPlan>
  log?: (id: string, diagnostic: TopicDiagnostic) => void
  now?: () => number
}

/** 按字段投影来源，原文摘录和核验引文只留在编排阶段。 */
function publicStory(story: EditorialStory & { publisher?: string }) {
  const { title, source, published, publisher } = story
  return { title, source, published, ...(publisher ? { publisher } : {}) }
}

/** 去掉标点和空格后识别照录和少量改写，公开结论仍保留出处。 */
function copiesSource(result: string, source: string): boolean {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const answer = normalize(result)
  const original = normalize(source)
  if (original.includes(answer)) return true
  if (answer.length < 10) return false
  let matching = 0
  for (let index = 0; index < answer.length - 2; index++) {
    if (index + 24 <= answer.length && original.includes(answer.slice(index, index + 24))) return true
    if (original.includes(answer.slice(index, index + 3))) matching++
  }
  return matching / (answer.length - 2) >= 0.72
}

/** 搜索词和核验引文只在服务端用于续查，公开来源链逐字段导出。 */
function publicResearch(research: TopicResearch | undefined) {
  if (!research) return
  const { topic, mode, from, to } = research.criteria
  const { status, candidates, checked } = research.initial
  const summaries = new Map(research.sources.map(({ id, story }) => [id, story.summary]))
  return {
    criteria: { topic, mode, from, to }, strategy: research.strategy, initial: { status, candidates, checked },
    planningFailed: research.planningFailed,
    sources: research.sources.map(({ id, stage, story }) => ({ id, stage, story: publicStory(story) })),
    questions: research.questions.map(({ id, sourceId, question, reason, evidenceNeeded, impact, status, failure, result, sourceIds }) => {
      const linkedSummaries = [sourceId, ...sourceIds].map(id => summaries.get(id))
      const safeResult = result && linkedSummaries.every(summary => summary !== undefined && !copiesSource(result, summary))
      return { id, sourceId, question, reason, evidenceNeeded, impact, status, failure, ...(safeResult ? { result } : {}), sourceIds }
    }),
    decisions: research.decisions.map(({ index, sourceIds, reason, adoptionReason, positionReason }) => ({
      index, sourceIds, reason, adoptionReason, positionReason,
    })),
    deferred: research.deferred?.map(({ sourceId, reason }) => ({ sourceId, reason })),
  }
}

/** 公开结果只含串联单显示所需的字段。 */
function publicEpisode(id: string, plan: TopicPlan, criteria: TopicCriteria) {
  const stories = plan.stories.map(publicStory)
  return {
    id, title: plan.title, story: stories[0], stories,
    sources: plan.sources.map(({ id, story }) => ({ id, story: publicStory(story) })),
    shots: plan.shots.map(({ speaker, text, purpose, reason, adoptionReason, positionReason, sourceIds, story, kind, sectionTitle }) => ({
      speaker, text, purpose, reason, adoptionReason, positionReason, sourceIds, story: publicStory(story), kind, sectionTitle,
      name: speaker === 'cat' ? '猫主播' : '狗主播',
    })),
    topicCriteria: criteria, research: publicResearch(plan.research),
  }
}

/** 匿名采集在独立服务保存短期结果，以专用会话标识限制读取。 */
export function createPublicTopicsApp({ origin, collect, log, now = Date.now }: PublicTopicsOptions) {
  const app = new Hono()
  const jobs = new Map<string, TopicJob>()
  const secure = new URL(origin).protocol === 'https:'
  const ownedJob = (id: string | undefined, owner: string | undefined) => {
    if (!id || !uuid.test(id)) return
    const job = jobs.get(id)
    if (job && job.expires <= now()) {
      jobs.delete(id)
      return
    }
    return job?.owner === owner ? job : undefined
  }
  app.use(endpoint, async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    await next()
  })
  app.use(endpoint + '/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    await next()
  })
  app.get(endpoint, c => c.json({ topicConfigured: Boolean(collect) }))
  app.post(endpoint, bodyLimit({ maxSize: 2048 }), async c => {
    if (c.req.header('origin') !== origin) return c.json({ error: '主题采集请求来源无效。' }, 403)
    if (!collect) return c.json({ error: '公开主题采集暂不可用。' }, 503)
    let input: TopicInput | undefined
    let continuation: Continuation | undefined
    let parent: TopicJob | undefined
    const cookie = getCookie(c, sessionCookie)
    try {
      const body = await c.req.json()
      if (body && typeof body === 'object' && ('parentId' in body || 'questionId' in body)) {
        parent = ownedJob(typeof body.parentId === 'string' ? body.parentId : undefined, cookie)
        if (!parent) return c.notFound()
        if (parent.running) return c.json({ error: '当前主题采集尚未完成。' }, 409)
        const research = parent.research
        const question = research?.questions.find(item => item.id === body.questionId && item.status !== 'verified')
        if (!research || !question) return c.notFound()
        const existing = parent.continuations?.get(question.id)
        if (existing && ownedJob(existing, cookie)) return c.json({ id: existing }, 202)
        input = research.criteria
        continuation = { research, questionId: question.id }
      } else {
        input = parseTopicInput(body)
      }
    } catch (error) {
      const message = error instanceof TopicCollectionError ? error.message : '采集条件格式无效。'
      return c.json({ code: 'invalid-input', error: message }, 400)
    }
    if (!input) return c.json({ code: 'invalid-input', error: '请输入采集主题。' }, 400)

    const owner = cookie && uuid.test(cookie) ? cookie : randomUUID()
    const id = randomUUID()
    const job: TopicJob = { owner, expires: now() + lifetime, running: true, activity: { stage: 'collect' } }
    jobs.set(id, job)
    if (parent && continuation) (parent.continuations ??= new Map()).set(continuation.questionId, id)
    setTimeout(() => jobs.delete(id), lifetime).unref()
    setCookie(c, sessionCookie, owner, { path: endpoint, httpOnly: true, secure, sameSite: 'Lax', maxAge: lifetime / 1000 })

    let phase: TopicDiagnosticStage = 'analysis'
    const diagnostic: TopicDiagnosticSink = event => {
      phase = event.stage
      if (job.activity) job.activity.phase = phase
      log?.(id, event)
    }
    void Promise.resolve().then(() => collect(input, diagnostic, continuation)).then(plan => {
      const { topic, mode, from, to } = plan
      const criteria = { topic, mode, ...(from ? { from } : {}), ...(to ? { to } : {}) }
      job.topicCriteria = criteria
      job.research = plan.research
      job.episode = publicEpisode(id, plan, criteria)
      job.activity = undefined
      log?.(id, { stage: 'planning', result: 'completed', accepted: plan.stories.length })
    }).catch((error: unknown) => {
      const specific = error instanceof TopicCollectionError ? error : undefined
      if (specific?.code === 'search-failed') phase = 'search'
      job.research = specific?.research ?? continuation?.research
      job.topicCriteria = specific?.criteria ?? job.research?.criteria
      job.activity = {
        stage: 'collect', phase, code: specific?.code ?? 'planning-failed',
        error: specific?.message ?? '主题串联单编排失败，请重试。', topicCriteria: job.topicCriteria,
      }
      log?.(id, { stage: phase, result: job.activity.code ?? 'planning-failed' })
    }).finally(() => {
      job.running = false
    })
    return c.json({ id }, 202)
  })
  app.get(endpoint + '/:id', c => {
    const job = ownedJob(c.req.param('id'), getCookie(c, sessionCookie))
    if (!job) return c.notFound()
    const { running, episode, activity, topicCriteria } = job
    return c.json({ running, episode, activity, topicCriteria, research: publicResearch(job.research) })
  })
  return app
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? 4179)
  const origin = URL.parse(process.env.MENGCAST_PUBLIC_TOPICS_ORIGIN ?? '')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('公开主题采集端口无效。')
  if (!origin || !['https:', 'http:'].includes(origin.protocol) || origin.href !== origin.origin + '/') {
    throw new Error('请设置公开主题采集的完整来源，不含路径。')
  }
  const apiBase = process.env.MENGCAST_TEXT_API_BASE
  const model = process.env.MENGCAST_TEXT_MODEL
  const apiKey = process.env.MENGCAST_TEXT_API_KEY
  const searchKey = process.env.SEARCH_API_KEY
  const collect = apiBase && model && apiKey && searchKey
    ? (input: TopicInput, diagnostic: TopicDiagnosticSink, continuation?: Continuation) => createTopicPlan(input,
        createEditorialModel({ apiBase, model, apiKey }), criteria => searchTopicNews(criteria, { apiKey: searchKey }, undefined, diagnostic),
        undefined, undefined, diagnostic, { continuation })
    : undefined
  const app = createPublicTopicsApp({ origin: origin.origin, collect, log: (id, event) => {
    console.log(JSON.stringify({ time: new Date().toISOString(), event: 'topic.collection', id, ...event }))
  } })
  serve({ hostname: '127.0.0.1', port, fetch: app.fetch })
}
