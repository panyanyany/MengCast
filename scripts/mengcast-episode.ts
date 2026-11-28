import { randomUUID } from 'node:crypto'
import { appendFile, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { type EditorialMedia } from './editorial-plan.ts'
import { discoverEditorialMedia, downloadEditorialMedia, parseSearchProvider } from './editorial-discovery.ts'
import { renderEditorialAnimation } from './editorial-render.ts'
import { muxEditorialShot } from './editorial-make-shot.ts'
import { searchTopicNews } from './editorial-topic-news.ts'
import { parseTopicInput, TopicCollectionError, type TopicInput, type TopicResearch, type TopicResearchOptions } from './editorial-topic-plan.ts'
import { defaultResearchFeeds, parseResearchFeeds } from './editorial-research-feeds.ts'
import { currentEditorialPlanningStep, EditorialPlanningError, type EditorialPlanningDiagnostic } from './editorial-topic-diagnostics.ts'
import { parseEditorialTextFallbacks, type EditorialProviderAttempt, type EditorialSourceInspector } from './editorial-workbench-visual.ts'
import { createEditorialVideoExcerpt } from './editorial-video-excerpt.ts'
import { createWorkbenchRun, currentWorkbenchRun, finishWorkbenchRun, inWorkbenchRun, logWorkbenchStep, startWorkbenchRun } from './mengcast-diagnostics.ts'
import { clearAnchorCache, readAnchorCacheStats } from './mengcast-anchor-cache.ts'
import { collectEpisodeDraft, parseRss, publicUrl, type EpisodeActivity } from './mengcast-episode-collect.ts'
import {
  createEpisodeProducer, EpisodeError, logUnexpectedError, orderedVisuals, secondsPerPreview,
  type Episode, type EpisodeSettings, type Run, type Shot, type Stage, type StoredVisual,
} from './mengcast-episode-production.ts'
export { parseRss }
export { buildSubtitleCues, splitSubtitleText } from './mengcast-subtitles.ts'

const defaults = {
  apiBase: 'https://api.openai.com/v1', textModel: 'gpt-4.1-mini',
  speechModel: 'tts-1', feed: 'https://www.nasa.gov/feed/', speechSpeed: 1,
}
type Settings = EpisodeSettings
type Activity = EpisodeActivity
type EditorialExecutors = {
  render?: typeof renderEditorialAnimation; mux?: typeof muxEditorialShot
  discover?: typeof discoverEditorialMedia; download?: typeof downloadEditorialMedia
  topicSearch?: typeof searchTopicNews; collectFeeds?: TopicResearchOptions['collectFeeds']
  inspectSource?: EditorialSourceInspector
  sourcing?: false
}
type EpisodeScope = {
  settingsDirectory?: string
  activityChanged?: (activity: Activity | undefined, running: boolean) => Promise<void>
}

let previewQueue = Promise.resolve()

/** 记录阶段、任务号和退出类型。上游内容、地址、密钥与命令参数不进入日志。 */
export function studioLog(directory: string, event: string, fields: Record<string, string | number | null> = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + '\n'
  return appendFile(join(directory, 'workbench.log'), line, { mode: 0o600 }).catch(() => {
    console.error('无法写入工作台日志。')
  })
}

/** 原子替换本地状态文件，避免重启时读取半写入的数据，失败时清理临时文件。 */
async function replaceJson(path: string, content: string) {
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, content, { mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

function saveJson(path: string, value: unknown) {
  return replaceJson(path, JSON.stringify(value, null, 2))
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

const mediaExtensions: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
}

/** 注册单人工作流。节目草稿和已完成镜头保存在服务端，页面刷新不触发建单。 */
export async function mountEpisode(app: Hono, directory: string, assets: string, run: Run, duration: (clip: string) => Promise<number>, executors: EditorialExecutors = {}, scope?: EpisodeScope) {
  const configPath = join(scope?.settingsDirectory ?? directory, 'settings.json')
  const episodePath = join(directory, 'episode.json')
  const researchPath = join(directory, 'topic-research.json')
  const loadSettings = async () => ({ ...defaults, ...await readJson<Partial<Settings>>(configPath) })
  let settings: Settings = await loadSettings()
  let episode = await readJson<Episode>(episodePath)
  let research = await readJson<TopicResearch>(researchPath) ?? episode?.research
  let activity: Activity | undefined
  let mutating = false
  let previewsRunning = 0

  if (scope?.settingsDirectory) {
    // 各期节目共用工作台配置，执行中的制作仍使用发起时的设置。
    app.use('*', async (_context, next) => {
      if (!mutating) {
        const latest = await loadSettings()
        if (!mutating) settings = latest
      }
      await next()
    })
  }

  const aiKey = () => settings.aiKey || process.env.OPENAI_API_KEY
  const fishKey = () => process.env.FISH_API_KEY?.trim()
  const kieKey = () => process.env.KIE_API_KEY?.trim()
  const videoKey = () => settings.videoKey || process.env.VIDEO_GENERATION_API_KEY
  const hasVideoProvider = () => Boolean(kieKey() || videoKey())
  const searchConfig = () => {
    const provider = parseSearchProvider(process.env.SEARCH_PROVIDER)
    const apiKey = process.env.SEARCH_API_KEY?.trim() ||
      (provider === 'brave' ? process.env.BRAVE_SEARCH_API_KEY?.trim() : undefined)
    return provider && apiKey ? { provider, apiKey } : undefined
  }
  const textConfig = () => {
    const apiBase = process.env.MENGCAST_TEXT_API_BASE
    const apiKey = process.env.MENGCAST_TEXT_API_KEY
    const model = process.env.MENGCAST_TEXT_MODEL
    if (apiBase || apiKey || model) return apiBase && apiKey ? { apiBase, apiKey, model: model || settings.textModel } : undefined
    const fallback = aiKey()
    return fallback ? { apiBase: settings.apiBase, apiKey: fallback, model: settings.textModel } : undefined
  }
  const safeSettings = () => ({
    apiBase: settings.apiBase, textModel: settings.textModel, speechModel: settings.speechModel, feed: settings.feed,
    aiConfigured: Boolean(aiKey()), textConfigured: Boolean(textConfig()), speechConfigured: Boolean(fishKey() || aiKey()),
    speechProvider: fishKey() ? 'fish' : 'compatible',
    searchConfigured: Boolean(searchConfig()), topicConfigured: searchConfig()?.provider === 'scrappa',
    generationConfigured: hasVideoProvider(), videoProvider: kieKey() ? 'kie' : 'h3', speechSpeed: settings.speechSpeed,
    researchFeeds: (settings.researchFeeds ?? defaultResearchFeeds).map(({ title, url }) => ({ title, url })),
  })
  const render = executors.render ?? renderEditorialAnimation
  const mux = executors.mux ?? muxEditorialShot
  const discover = executors.discover ?? discoverEditorialMedia
  const download = executors.download ?? downloadEditorialMedia
  const topicSearch = executors.topicSearch ?? searchTopicNews
  /** 供应商尝试只记录安全分类，便于区分耗尽重试与备用切换。 */
  function logProviderAttempt(operation: 'text' | 'search' | 'x' | 'vision', event: EditorialProviderAttempt) {
    void logWorkbenchStep({ ...event, operation, phase: operation, ...currentEditorialPlanningStep() }, true)
  }
  let pendingWrite = Promise.resolve()
  const persist = () => {
    const content = JSON.stringify(episode, null, 2)
    pendingWrite = pendingWrite.catch(() => undefined).then(() => replaceJson(episodePath, content))
    return pendingWrite
  }

  /** 只为已校验且许可允许使用的素材建立本地预览。 */
  async function cacheMedia(item: EditorialMedia) {
    const started = performance.now()
    const reportStep = (result: string, code?: string) => logWorkbenchStep({
      phase: 'material-preparation', operation: 'download', result, code, allowedIds: [item.id],
      elapsedMs: Math.round(performance.now() - started),
    })
    if (item.license === 'prohibited') {
      await reportStep('failed', 'media-license-prohibited')
      return
    }
    const result = await download(item).catch(() => undefined)
    const extension = result && mediaExtensions[result.contentType]
    if (!result || !extension) {
      await reportStep('failed', result ? 'media-format-unsupported' : 'media-download-unavailable')
      return
    }
    const preview = randomUUID() + '.' + extension
    await writeFile(join(directory, preview), result.bytes, { mode: 0o600, flag: 'wx' })
    await reportStep('ready')
    return preview
  }
  const interrupted = episode?.shots.flatMap(shot => (shot.visuals ?? []).filter(visual => visual.previewStatus === 'preparing')) ?? []
  for (const visual of interrupted) {
    visual.previewStatus = 'failed'
    visual.previewError = '服务重启中断了预览准备，可单独重试。'
  }
  if (interrupted.length) await persist()

  /** 调研与串联单分开落盘，记录哪一项写入失败。 */
  const saveCollection = async (operation: 'save-research' | 'save-rundown', action: () => Promise<void>) => {
    try {
      await action()
      await logWorkbenchStep({ phase: 'save', operation, result: 'ready' })
    } catch {
      throw new EpisodeError('未能保存采集成果，请检查工作台数据目录。', operation + '-failed', undefined, 'save')
    }
  }
  const saveRundown = (path: string, value: Episode) => saveCollection('save-rundown', () => saveJson(path, value))
  // 最新调查与已成功的串联单分别保存，失败时仍能查看线索及继续补查。
  const persistResearch = (trace?: TopicResearch) => saveCollection('save-research', async () => {
    if (trace) await saveJson(researchPath, trace)
    else await rm(researchPath, { force: true })
    research = trace
  })
  const notifyActivity = () => scope?.activityChanged?.(activity, mutating).catch(() =>
    logWorkbenchStep({ phase: activity?.diagnostic?.phase, code: 'activity-save-failed', result: 'failed' }))
  const report = async (stage: Stage, index?: number) => {
    const diagnostic = activity?.diagnostic
    activity = { ...activity, stage, index, diagnostic: diagnostic && { ...diagnostic, phase: stage } }
    await notifyActivity()
    await logWorkbenchStep({ phase: stage, index, result: 'started' })
  }

  /** 保留编排校验定位所需字段，具体新闻和模型输出留在业务产物中。 */
  const reportPlanning = ({ phase, stepId, result, errorCode, field, allowedIds, elapsedMs, status }: EditorialPlanningDiagnostic) => {
    if (activity?.diagnostic) {
      activity.diagnostic = { runId: activity.diagnostic.runId, phase, code: errorCode ?? 'run-started', field }
    }
    void logWorkbenchStep({ phase, stepId, result, code: errorCode, field, allowedIds, elapsedMs, status })
  }

  const anchorCacheDir = () => join(scope?.settingsDirectory ?? directory, 'anchor-cache')
  const producer = createEpisodeProducer({
    directory, assets, anchorCacheDir, getSettings: () => settings, defaultSpeechSpeed: defaults.speechSpeed,
    aiKey, fishKey, kieKey, videoKey, textConfig, run, duration, render, mux, report, persist, logProviderAttempt,
  })

  function launch(stage: Stage, action: () => Promise<void>) {
    if (mutating || previewsRunning) return false
    const inherited = currentWorkbenchRun()
    const trace = inherited ?? createWorkbenchRun(directory, stage === 'collect' ? 'collect' : 'generate')
    const priorResearch = research
    mutating = true
    activity = { stage, diagnostic: { runId: trace.id, phase: stage, code: 'run-started' } }
    void inWorkbenchRun(trace, async () => {
      try {
        if (!inherited) await startWorkbenchRun(trace, stage)
        await report(stage)
        await action()
        const checked = stage === 'collect' ? research?.initial.checked ?? episode?.sources?.length : undefined
        const retained = episode?.shots.length ?? 0
        const incomplete = stage === 'collect' && (
          research?.initial.status === 'partial' || research?.questions.some(question => question.status !== 'verified') ||
          episode?.visualSourcing?.some(item =>
            item.needs.some(need => need.attempts.some(attempt => attempt.status === 'failed' || attempt.status === 'pending')))
        )
        const outcome = incomplete ? 'partial' : 'success'
        const code = incomplete ? 'run-partial' : 'run-complete'
        const phase = activity?.diagnostic?.phase ?? stage
        const diagnostic = { runId: trace.id, phase, code, checked, retained, outcome } as const
        await finishWorkbenchRun(trace, outcome, diagnostic)
        activity = { stage, diagnostic }
      } catch (error) {
        const current = activity?.stage ?? stage
        const topicError = error instanceof TopicCollectionError ? error : undefined
        const planning = error instanceof EditorialPlanningError ? error.detail : topicError?.planning
        const local = error instanceof EpisodeError ? error : undefined
        const code = planning?.errorCode ?? topicError?.code ?? local?.code ?? 'run-failed'
        const outcome = code === 'no-results' ? 'no-results' : 'failed'
        const phase = planning?.phase ?? local?.phase ?? activity?.diagnostic?.phase ?? current
        const checked = stage === 'collect' && research !== priorResearch ? research?.initial.checked : undefined
        const retained = episode?.shots.length ?? 0
        const diagnostic = { runId: trace.id, phase, code, field: planning?.field, checked, retained, outcome } as const
        const message = topicError?.message ?? (error instanceof EpisodeError ? error.message : '本地制作失败，请查看后台日志。')
        if (!topicError && !(error instanceof EpisodeError) && !(error instanceof EditorialPlanningError)) {
          logUnexpectedError(`launch:${current}`, error)
        }
        activity = { ...activity, stage: current, error: message, diagnostic, ...(topicError ? {
          code: topicError.code, topicCriteria: topicError.criteria ?? activity?.topicCriteria,
        } : {}) }
        await finishWorkbenchRun(trace, outcome, { ...diagnostic, index: activity.index,
          stepId: planning?.stepId, allowedIds: planning?.allowedIds, status: planning?.status ?? local?.status })
      } finally {
        mutating = false
        await notifyActivity()
      }
    })
    return true
  }

  /** 各期预览串行使用渲染器，某项失败只更新自己的卡片。 */
  function queueVisual(shot: Shot, visual: StoredVisual, index: number, visualIndex: number) {
    const parent = currentWorkbenchRun()
    const trace = parent?.operation === 'preview' ? parent : createWorkbenchRun(directory, 'preview', parent?.draftId)
    const location = { phase: 'preview', index, visualIndex }
    previewsRunning++
    previewQueue = previewQueue.then(() => inWorkbenchRun(trace, async () => {
      await startWorkbenchRun(trace, 'preview')
      let output: string | undefined
      let code = 'preview-complete'
      try {
        if (visual.kind === 'animation') {
          if (!visual.animationBrief) throw new EpisodeError('本段缺少示意动画说明。', 'animation-brief-missing')
          output = randomUUID() + '.mp4'
          await producer.makeAnimation(shot, index, secondsPerPreview, join(directory, output), visual.animationBrief)
        } else if (visual.media?.excerptRange) {
          if (!visual.originalPreview) throw new EpisodeError('原片未保留，无法重建已核验的片段。', 'preview-original-missing')
          output = randomUUID() + '.mp4'
          const excerpt = await createEditorialVideoExcerpt({
            input: join(directory, visual.originalPreview), output: join(directory, output),
            source: visual.media.source, purpose: shot.purpose ?? shot.text, range: visual.media.excerptRange,
          })
          if (excerpt.status !== 'ready') throw new EpisodeError('未能按已核验的时间范围重建片段。', 'preview-excerpt-failed')
        } else if (visual.media?.sourceExcerpt) {
          throw new EpisodeError('已核验的原文图卡文件不可用，请重新采集。', 'preview-card-unavailable')
        } else if (visual.media) {
          output = await cacheMedia(visual.media)
        }
        if (!output) throw new EpisodeError('没有可用的素材预览。')
        visual.preview = output
        if (visualIndex === 0) shot.preview = output
        visual.previewStatus = 'ready'
        delete visual.previewError
      } catch (error) {
        if (output) await rm(join(directory, output), { force: true }).catch(() => undefined)
        if (!(error instanceof EpisodeError)) logUnexpectedError(`preview:${index}:${visualIndex}`, error)
        visual.previewStatus = 'failed'
        visual.previewError = error instanceof EpisodeError ? error.message : '素材预览失败，请查看后台日志。'
        code = (error instanceof EpisodeError && error.code) || 'preview-failed'
      }
      await persist()
      await finishWorkbenchRun(trace, visual.previewStatus === 'ready' ? 'success' : 'failed', { ...location, code })
    })).catch(() => finishWorkbenchRun(trace, 'failed', { ...location, code: 'preview-save-failed' }))
      .finally(() => { previewsRunning-- })
  }

  app.get('/api/settings', async c => c.json({ ...safeSettings(), anchorCache: await readAnchorCacheStats(anchorCacheDir()) }))
  app.post('/api/settings/anchor-cache/clear', async c => {
    if (mutating) return c.json({ error: '当前有制作任务运行中，请完成后再清理。' }, 409)
    try {
      const result = await clearAnchorCache(anchorCacheDir())
      await studioLog(scope?.settingsDirectory ?? directory, 'anchor-cache.cleared', result)
      return c.json({ ...result, anchorCache: await readAnchorCacheStats(anchorCacheDir()) })
    } catch (error) {
      logUnexpectedError('anchor-cache.clear', error)
      return c.json({ error: '清空主播镜头缓存失败，请检查工作台存储权限。' }, 500)
    }
  })
  app.post('/api/settings', bodyLimit({ maxSize: 8192 }), async c => {
    if (mutating) return c.json({ error: '当前任务完成后再更新设置。' }, 409)
    const data = await c.req.json().catch(() => null)
    if (!data || typeof data !== 'object') return c.json({ error: '设置格式无效。' }, 400)
    const apiBase = publicUrl(data.apiBase || defaults.apiBase)
    const feed = publicUrl(data.feed || defaults.feed)
    if (!apiBase || !feed || URL.parse(apiBase)?.search) return c.json({ error: '请填写有效的 HTTPS 服务地址和 RSS 地址。' }, 400)
    const textModel = data.textModel || defaults.textModel
    const speechModel = data.speechModel || defaults.speechModel
    const speechSpeed: unknown = data.speechSpeed === undefined ? settings.speechSpeed : data.speechSpeed
    if (typeof speechSpeed !== 'number' || !Number.isFinite(speechSpeed) || speechSpeed < 0.5 || speechSpeed > 2) {
      return c.json({ error: '默认语速须介于 0.5 和 2 之间。' }, 400)
    }
    if (![textModel, speechModel].every(value => typeof value === 'string' && /^[\w./:-]{1,100}$/.test(value)) ||
      ![data.aiKey, data.videoKey].every(value => value === undefined || typeof value === 'string' && /^[!-~]{0,512}$/.test(value))) {
      return c.json({ error: '模型名称或 API 密钥格式无效。' }, 400)
    }
    const updated = { ...settings, apiBase: apiBase.replace(/\/$/, ''), feed, textModel, speechModel, speechSpeed }
    if (mutating) return c.json({ error: '当前任务完成后再更新设置。' }, 409)
    if (updated.apiBase !== settings.apiBase && aiKey() && !data.aiKey) {
      return c.json({ error: '更换接口地址时，请填写新服务对应的 API 密钥。' }, 400)
    }
    if (data.aiKey) updated.aiKey = data.aiKey
    if (data.videoKey) updated.videoKey = data.videoKey
    try {
      if ('researchFeeds' in data) updated.researchFeeds = parseResearchFeeds(data.researchFeeds ?? undefined)
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '栏目来源格式无效。' }, 400)
    }
    mutating = true
    try {
      await saveJson(configPath, updated)
      settings = updated
      await studioLog(directory, 'settings.saved')
      return c.json(safeSettings())
    } finally { mutating = false }
  })

  app.get('/api/episode', async c => {
    await pendingWrite.catch(() => undefined)
    return c.json({ episode, research, activity, running: mutating, ...safeSettings() })
  })
  app.post('/api/episode/collect', bodyLimit({ maxSize: 2048 }), async c => {
    let topic: TopicInput | undefined
    let continuation: TopicResearchOptions['continuation']
    let resumeResearch: TopicResearch | undefined
    try {
      const raw = (await c.req.text()).trim()
      const body: unknown = raw ? JSON.parse(raw) : undefined
      if (body && typeof body === 'object' && 'resume' in body && body.resume === true) {
        if (!research?.sources.length) {
          return c.json({ error: '没有可继续的已核验调研资料，请重新采集。', code: 'invalid-input' }, 400)
        }
        topic = research.criteria
        resumeResearch = research
      } else if (body && typeof body === 'object' && 'questionId' in body) {
        if (typeof body.questionId !== 'string' || !body.questionId) {
          return c.json({ error: '待核问题编号无效。', code: 'invalid-input' }, 400)
        }
        const question = research?.questions.find(item => item.id === body.questionId && item.status !== 'verified')
        if (!research || !question) return c.json({ error: '没有可继续补查的待核问题。' }, 404)
        topic = research.criteria
        continuation = { research, questionId: question.id }
      } else {
        topic = parseTopicInput(body)
      }
    } catch (error) {
      const message = error instanceof TopicCollectionError ? error.message : '采集条件格式无效。'
      return c.json({ error: message, code: 'invalid-input' }, 400)
    }
    const text = textConfig()
    if (!text) return c.json({ error: '请先配置文本服务。', code: 'text-config-required' }, 400)
    let textFallbacks: ReturnType<typeof parseEditorialTextFallbacks>
    try { textFallbacks = parseEditorialTextFallbacks(process.env.MENGCAST_TEXT_FALLBACKS) }
    catch { return c.json({ error: '文本备用供应商配置无效。', code: 'text-fallback-config-invalid' }, 400) }
    const search = searchConfig()
    if (topic && search?.provider !== 'scrappa') return c.json({ error: '主题采集需要配置 Scrappa 搜索服务。', code: 'search-config-required' }, 400)
    if (!launch('collect', () => collectEpisodeDraft({
      directory, episodePath, settings, text, textFallbacks, search, topic, continuation, resumeResearch,
      sourcingDisabled: executors.sourcing === false, inspectSource: executors.inspectSource,
      collectFeeds: executors.collectFeeds, discover, topicSearch, cacheMedia,
      getEpisode: () => episode, setEpisode: next => { episode = next },
      getResearch: () => research, getActivity: () => activity,
      persistResearch, saveRundown, reportPlanning, logProviderAttempt, queueVisual,
    }))) return c.json({ error: '已有任务正在运行。' }, 409)
    return c.json({ accepted: true }, 202)
  })

  app.post('/api/episode/preview', bodyLimit({ maxSize: 2048 }), async c => {
    const data = await c.req.json().catch(() => null)
    const index: unknown = data?.index
    const visualIndex: unknown = data?.visualIndex
    if (typeof index !== 'number' || !Number.isInteger(index) || typeof visualIndex !== 'number' || !Number.isInteger(visualIndex)) {
      return c.json({ error: '素材编号无效。' }, 400)
    }
    const shot = episode?.shots[index]
    if (!shot) return c.json({ error: '找不到该段。' }, 404)
    const visuals = orderedVisuals(shot)
    const visual = visuals[visualIndex]
    if (!visual || visual.kind === 'anchor') return c.json({ error: '找不到可重试的素材。' }, 404)
    if (mutating) return c.json({ error: '当前制作任务完成后再重试。' }, 409)
    if (visual.previewStatus === 'preparing') return c.json({ accepted: true }, 202)
    if (visual.previewStatus === 'ready' && visual.preview && await stat(join(directory, visual.preview)).catch(() => undefined)) {
      return c.json({ error: '此素材已经就绪。' }, 409)
    }
    if (mutating) return c.json({ error: '当前制作任务完成后再重试。' }, 409)
    if (episode?.shots[index] !== shot) return c.json({ error: '该段已更新，请刷新页面。' }, 409)
    if (orderedVisuals(shot)[visualIndex].previewStatus === 'preparing') return c.json({ accepted: true }, 202)
    shot.visuals = visuals
    visual.previewStatus = 'preparing'
    delete visual.previewError
    const saving = persist()
    previewsRunning++
    try {
      await saving
      queueVisual(shot, visual, index, visualIndex)
    } catch (error) {
      visual.previewStatus = 'failed'
      visual.previewError = '未能保存预览状态，可单独重试。'
      throw error
    } finally { previewsRunning-- }
    return c.json({ accepted: true }, 202)
  })

  app.post('/api/episode/generate', bodyLimit({ maxSize: 2048 }), async c => {
    if (!episode) return c.json({ error: '请先采集一份节目草稿。', code: 'draft-required' }, 400)
    const data = await c.req.json().catch(() => null)
    const index: unknown = data?.index
    const current = episode
    if (data?.id !== current.id) return c.json({ error: '节目已更新，请刷新详情后重试。', code: 'rundown-updated' }, 409)
    if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || !current.shots[index])) {
      return c.json({ error: '镜头编号无效。', code: 'shot-invalid' }, 400)
    }
    const requested = current.shots.map((shot, position) => ({ shot, position })).filter(({ shot, position }) =>
      index === position || (index === undefined && (!shot.video || shot.pending || shot.error)))
    if (requested.some(({ shot }) => !shot.pending && (!shot.audio ||
      (shot.audioSpeed !== undefined && shot.audioSpeed !== settings.speechSpeed))) && !fishKey() && !aiKey()) {
      return c.json({ error: '请先配置配音服务。', code: 'speech-config-required' }, 400)
    }
    if (requested.some(({ shot }) => !shot.kind || shot.kind === 'anchor') && !hasVideoProvider()) {
      return c.json({ error: '请先配置主播视频生成服务。', code: 'video-config-required' }, 400)
    }
    if (requested.some(({ shot }) => !shot.visuals && shot.kind === 'animation') && !textConfig()) {
      return c.json({ error: '请先配置文本服务。', code: 'text-config-required' }, 400)
    }
    if (requested.some(({ shot }) => shot.visuals?.some(visual => visual.kind !== 'anchor' && !visual.preview))) {
      return c.json({ error: '该段素材尚未准备好，请先查看预览或重试失败的素材。', code: 'media-not-ready' }, 409)
    }
    if (!launch('shot', async () => {
      // 用户显式点「重做这段」且该段已有旧成片时跳过缓存重新生成；其余情况自动命中共享主播缓存。
      for (const { position, shot } of requested) await producer.makeShot(current, position, !(index !== undefined && Boolean(shot.video)))
      if (current.shots.every(shot => shot.video && !shot.error)) await producer.compose(current)
    })) return c.json({ error: '已有任务正在运行。' }, 409)
    return c.json({ accepted: true }, 202)
  })
  return videoKey
}
