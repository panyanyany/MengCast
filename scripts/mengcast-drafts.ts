import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { parseTopicInput, TopicCollectionError, type TopicInput } from './editorial-topic-plan.ts'
import { createWorkbenchRun, finishWorkbenchRun, inWorkbenchRun, startWorkbenchRun, type WorkbenchDiagnostic } from './mengcast-diagnostics.ts'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const draftId = new RegExp('^' + uuid + '$')
const legacyEpisode = new RegExp('^episode-' + uuid + '\\.json$')
const legacyMedia = new RegExp('^' + uuid + '\\.(?:jpeg|jpg|png|webp|mp4|mov|webm|wav|mp3|m4a|srt)$')
export const draftPagePath = new RegExp('^/episodes/' + uuid + '$')

type DraftActivity = { stage: string; error?: string; diagnostic?: WorkbenchDiagnostic }
type DraftStatus = 'collecting' | 'ready' | 'failed' | 'interrupted' | 'generating'
type Draft = {
  id: string
  title: string
  createdAt: string
  status: DraftStatus
  input: TopicInput | Record<string, never>
  activity?: DraftActivity
}
type SavedEpisode = { id: string; title: string; topicCriteria?: TopicInput }
type DraftAction = 'collect' | 'generate' | 'preview'
type DraftRuntimeDetail = Record<string, unknown> & { running?: boolean; activity?: DraftActivity }

export type DraftRuntimeFactory = (app: Hono, directory: string,
  activityChanged: (activity: DraftActivity | undefined, running: boolean) => Promise<void>) => Promise<void>

type DraftOptions = {
  directory: string
  createRuntime: DraftRuntimeFactory
  legacyBusy?: () => boolean
}

/** 草稿状态原子替换，正在处理时跨浏览器也总能读取完整文件。 */
async function saveDraft(directory: string, draft: Draft) {
  const pending = join(directory, 'draft-' + randomUUID() + '.tmp')
  try {
    await writeFile(pending, JSON.stringify(draft), { mode: 0o600, flag: 'wx' })
    await rename(pending, join(directory, 'draft.json'))
  } finally {
    await rm(pending, { force: true })
  }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** 迁移旧节目时只复制它已引用的媒体，不触发补采集、配音或动画任务。 */
function referencedMedia(value: unknown, files = new Set<string>()) {
  if (typeof value === 'string' && legacyMedia.test(value)) files.add(value)
  if (value && typeof value === 'object') {
    for (const [key, field] of Object.entries(value)) {
      if (key === 'pending' && typeof field === 'string' && field.endsWith('.mp4') && legacyMedia.test(field)) {
        files.add(field + '.task')
      }
      referencedMedia(field, files)
    }
  }
  return files
}

async function migrateEpisodes(directory: string, base: string) {
  const files = await readdir(directory)
  const episodes = ['episode.json', ...files.filter(file => legacyEpisode.test(file))]
  for (const file of episodes) {
    const path = join(directory, file)
    const episode = await readJson<SavedEpisode>(path)
    if (!episode || !draftId.test(episode.id) || typeof episode.title !== 'string') continue
    const destination = join(base, episode.id)
    if (await readJson<Draft>(join(destination, 'draft.json'))) continue
    const saved = await stat(path)
    await mkdir(destination, { recursive: true, mode: 0o700 })
    await copyFile(path, join(destination, 'episode.json'))
    for (const name of referencedMedia(episode)) {
      await copyFile(join(directory, name), join(destination, name), constants.COPYFILE_FICLONE).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
    await saveDraft(destination, {
      id: episode.id, title: episode.title, createdAt: saved.mtime.toISOString(),
      status: 'ready', input: episode.topicCriteria ?? {},
    })
  }
}

/** 每期使用独立的节目状态和媒体目录，沿用现有采集与制作的公共边界。 */
export async function mountDrafts(app: Hono, { directory, createRuntime, legacyBusy }: DraftOptions) {
  const base = join(directory, 'episodes')
  const runtimes = new Map<string, Promise<Hono>>()
  const drafts = new Map<string, Draft>()
  let working: string | undefined
  const busy = () => Boolean(working || legacyBusy?.())

  await mkdir(base, { recursive: true, mode: 0o700 })
  await migrateEpisodes(directory, base)
  for (const id of await readdir(base)) {
    if (!draftId.test(id)) continue
    const location = join(base, id)
    const draft = await readJson<Draft>(join(location, 'draft.json'))
    if (!draft || draft.id !== id) continue
    if (draft.status === 'collecting' || draft.status === 'generating') {
      const collecting = draft.status === 'collecting'
      const stage = collecting ? 'collect' : 'shot'
      const existing = draft.activity?.diagnostic
      const diagnostic = existing && { ...existing, phase: existing.phase ?? stage, code: 'run-interrupted', outcome: 'interrupted' as const }
      if (diagnostic) {
        const run = createWorkbenchRun(location, collecting ? 'collect' : 'generate', id, diagnostic.runId)
        await finishWorkbenchRun(run, 'interrupted', diagnostic)
      }
      draft.activity = { stage, error: '工作台重启，任务已中断。请在本期重试。', diagnostic }
      draft.status = 'interrupted'
      await saveDraft(location, draft)
    }
    drafts.set(id, draft)
  }

  /** 仅在任务结束时更新摘要。文件已先由节目任务落盘，失败原因仍保留在原草稿。 */
  async function settle(draft: Draft, activity: DraftActivity | undefined) {
    const location = join(base, draft.id)
    try {
      const episode = await readJson<SavedEpisode>(join(location, 'episode.json'))
      if (episode?.title) draft.title = episode.title
      draft.status = activity?.error ? 'failed' : 'ready'
      draft.activity = activity
      await saveDraft(location, draft)
    } finally {
      if (working === draft.id) working = undefined
    }
  }

  function runtime(draft: Draft) {
    const existing = runtimes.get(draft.id)
    if (existing) return existing
    const child = new Hono()
    const initialized = createRuntime(child, join(base, draft.id), async (activity, running) => {
      if (!running) await settle(draft, activity)
      else if (activity) {
        draft.activity = activity
        await saveDraft(join(base, draft.id), draft)
      }
    }).then(() => child).catch(error => {
      runtimes.delete(draft.id)
      throw error
    })
    runtimes.set(draft.id, initialized)
    return initialized
  }

  /** 从同一期草稿启动采集、生成或单项预览，阻止同时触发多个整期计费任务。 */
  async function dispatch(draft: Draft, action: DraftAction, body: string, options: { reserved?: boolean; input?: Draft['input'] } = {}) {
    if (action !== 'preview') {
      if (!options.reserved && busy()) return Response.json({ error: '已有节目任务正在运行。' }, { status: 409 })
      working = draft.id
    }
    const previousInput = draft.input
    const previousStatus = draft.status
    const previousActivity = draft.activity
    const location = join(base, draft.id)
    const run = createWorkbenchRun(location, action, draft.id)
    const stage = action === 'generate' ? 'shot' : action
    const reject = async (message: string, code: string, status?: number) => {
      const diagnostic: WorkbenchDiagnostic = { runId: run.id, phase: stage, code, outcome: 'failed' }
      await finishWorkbenchRun(run, 'failed', { ...diagnostic, status, retained: await readJson<{ shots?: unknown[] }>(join(location, 'episode.json'))
        .then(previous => previous?.shots?.length ?? 0, () => undefined) })
      draft.input = previousInput
      // 已有草稿遇到同步 4xx 拒绝（如预览尚未就绪或重复触发）时恢复进入前状态，不覆盖成 failed。
      if (!options.reserved && status !== undefined && status >= 400 && status < 500) {
        try {
          draft.status = previousStatus
          draft.activity = previousActivity
          await saveDraft(location, draft)
        } finally {
          if (working === draft.id) working = undefined
        }
        return
      }
      await settle(draft, { stage, error: message, diagnostic })
    }
    try {
      if (action !== 'preview') {
        // 在后台任务开始前落盘，重启后仍能用本次采集条件重试。
        if (options.input) draft.input = options.input
        draft.status = action === 'collect' ? 'collecting' : 'generating'
        draft.activity = { stage, diagnostic: { runId: run.id, phase: stage, code: 'run-started' } }
        await saveDraft(location, draft)
        await startWorkbenchRun(run, stage)
      }
      const child = await runtime(draft)
      const result = await inWorkbenchRun(run, () => child.request('/api/episode/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      }))
      if (action !== 'preview' && result.status !== 202) {
        const outcome: unknown = await result.clone().json().catch(() => null)
        const message = outcome && typeof outcome === 'object' && 'error' in outcome ? outcome.error : undefined
        const code = outcome && typeof outcome === 'object' && 'code' in outcome && typeof outcome.code === 'string' ? outcome.code : 'request-rejected'
        await reject(typeof message === 'string' ? message : '无法启动节目任务。', code, result.status)
      }
      return result
    } catch (error) {
      const name = error instanceof Error ? error.name : typeof error
      const errCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : ''
      console.error('[mengcast-drafts] dispatch.failed', draft.id, action, name, errCode)
      if (action !== 'preview') {
        await reject('无法启动节目任务。请查看后台日志。', 'run-start-failed')
      }
      throw error
    }
  }

  function findDraft(id: string) {
    return draftId.test(id) ? drafts.get(id) : undefined
  }

  app.get('/api/episodes', c => c.json({
    items: [...drafts.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ id, title, status, createdAt }) => ({ id, title, status, createdAt })),
  }))

  app.post('/api/episodes', bodyLimit({ maxSize: 2048 }), async c => {
    let input: Draft['input']
    try {
      const raw = (await c.req.text()).trim()
      input = parseTopicInput(raw ? JSON.parse(raw) : undefined) ?? {}
    } catch (error) {
      return c.json({
        error: error instanceof TopicCollectionError ? error.message : '采集条件格式无效。',
        code: 'invalid-input',
      }, 400)
    }
    if (busy()) return c.json({ error: '已有节目任务正在运行。' }, 409)
    const id = randomUUID()
    working = id
    const draft: Draft = {
      id, title: input.topic || '节目草稿', status: 'collecting', input,
      createdAt: new Date().toISOString(),
    }
    const location = join(base, id)
    try {
      await mkdir(location, { mode: 0o700 })
      await saveDraft(location, draft)
    } catch (error) {
      working = undefined
      throw error
    }
    drafts.set(id, draft)
    await dispatch(draft, 'collect', JSON.stringify(input), { reserved: true }).catch(error => {
      const name = error instanceof Error ? error.name : typeof error
      console.error('[mengcast-drafts] create.dispatch.failed', id, name)
    })
    return c.json({ id }, 202)
  })

  app.get('/api/episodes/:id', async c => {
    const draft = findDraft(c.req.param('id'))
    if (!draft) return c.notFound()
    const child = await runtime(draft)
    const response = await child.request('/api/episode')
    const detail = await response.json() as DraftRuntimeDetail
    const { activity, ...summary } = draft
    return c.json({
      ...detail, draft: summary, running: working === draft.id && detail.running !== false,
      activity: draft.status === 'failed' || draft.status === 'interrupted' ? activity : detail.activity ?? activity,
    })
  })

  app.post('/api/episodes/:id/:action', bodyLimit({ maxSize: 2048 }), async c => {
    const draft = findDraft(c.req.param('id'))
    const action = c.req.param('action')
    if (!draft || (action !== 'collect' && action !== 'generate' && action !== 'preview')) return c.notFound()
    const body = (await c.req.text()).trim()
    if (action !== 'collect') return dispatch(draft, action, body || '{}')
    if (!body) return dispatch(draft, action, JSON.stringify(draft.input))
    let input: Draft['input']
    try {
      const request: unknown = JSON.parse(body)
      // 断点继续采集与单问题续查均保留这一期已确认的主题条件，不覆写 draft.input。
      if (request && typeof request === 'object' && !Array.isArray(request)) {
        if ('resume' in request && request.resume === true) {
          return dispatch(draft, action, JSON.stringify({ resume: true }))
        }
        if ('questionId' in request) {
          if (typeof request.questionId !== 'string' || !request.questionId) {
            return c.json({ error: '待核问题编号无效。', code: 'invalid-input' }, 400)
          }
          return dispatch(draft, action, JSON.stringify({ questionId: request.questionId }))
        }
      }
      input = parseTopicInput(request) ?? {}
    } catch (error) {
      return c.json({
        error: error instanceof TopicCollectionError ? error.message : '采集条件格式无效。',
        code: 'invalid-input',
      }, 400)
    }
    return dispatch(draft, action, JSON.stringify(input), { input })
  })

  return {
    folder: (id: string) => findDraft(id) ? join(base, id) : undefined,
    isBusy: () => Boolean(working),
  }
}
