import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { serve } from '@hono/node-server'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { serveStatic } from '@hono/node-server/serve-static'
import { mountEpisode, studioLog } from './mengcast-episode.ts'
import { mountWorkbenchAuth } from './mengcast-workbench-auth.ts'
import { loginPageHtml } from './mengcast-workbench-login.ts'
import { mountDrafts } from './mengcast-drafts.ts'

const port = Number(process.argv[2] ?? 4178)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效端口。')
const address = `127.0.0.1:${port}`
const directory = resolve(process.env.MENGCAST_WORKBENCH_DIR || '.local/mengcast-workbench')
const assets = resolve('dist/workbench/web')
await mkdir(directory, { recursive: true, mode: 0o700 })
const app = new Hono()
const jobs = new Map<string, { state: 'running' | 'done' | 'failed', error?: string }>()
const allowedUploads = /^(?:jpg|jpeg|png|webp|wav|mp3|m4a|mp4|mov|srt)$/
const imageId = /^(?:[0-9a-f-]{36}\.(?:jpg|jpeg|png|webp)|(?:cat|dog)\.jpg)$/
const audioId = /^[0-9a-f-]{36}\.(?:wav|mp3|m4a)$/
const clipId = /^[0-9a-f-]{36}\.(?:mp4|mov)$/
const subtitleId = /^[0-9a-f-]{36}\.srt$/
const mediaId = /^[0-9a-f-]{36}\.[a-z0-9]+$/

mountWorkbenchAuth(app, {
  address,
  origin: process.env.MENGCAST_WORKBENCH_ORIGIN,
  username: process.env.MENGCAST_WORKBENCH_USERNAME,
  passwordHash: process.env.MENGCAST_WORKBENCH_PASSWORD_HASH,
  renderLogin: loginPageHtml,
})
app.get('/', serveStatic({ root: './dist/workbench/web', path: 'index.html' }))
app.get('/ui/*', serveStatic({ root: './dist/workbench/web', rewriteRequestPath: path => path.slice(3) }))

/** 复用 CLI 的本地处理、建单收据和导出。后台运行让长任务可以轮询。 */
function startIn(jobDirectory: string, command: string, id: string, args: string[], key = videoKey()): Promise<void> {
  const status: { state: 'running' | 'done' | 'failed', error?: string } = { state: 'running' }
  jobs.set(id, status)
  const started = Date.now()
  void studioLog(jobDirectory, 'media.start', { command, id })
  const child = spawn(process.execPath, ['dist/workbench/bin/mengcast.mjs', command, ...args, '--out', join(jobDirectory, id)], {
    env: { ...process.env, VIDEO_GENERATION_API_KEY: key },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let error = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { error = (error + chunk).slice(-500) })
  child.on('error', () => { status.state = 'failed'; status.error = '无法启动制作命令。' })
  return new Promise<void>((resolve, reject) => {
    child.on('close', code => {
      status.state = code === 0 ? 'done' : 'failed'
      if (code !== 0 && !status.error) status.error = error.trim() || '制作命令执行失败。'
      const detail = status.error?.match(/HTTP \d{3}|任务生成失败|建单结果未知|轮询超时|ffmpeg|ffprobe|变速后的配音/)?.[0] ?? null
      void studioLog(jobDirectory, 'media.end', { command, id, code, detail, elapsedMs: Date.now() - started })
      if (code === 0) resolve()
      else reject(new Error(status.error))
    })
  })
}

const exec = promisify(execFile)
async function duration(path: string) {
  try {
    const result = await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path])
    return Number(result.stdout.trim())
  } catch { return NaN }
}
const start = (command: string, id: string, args: string[], key?: string) => startIn(directory, command, id, args, key)
let legacyEditing = false
// 原接口供旧调用者继续访问，但仍与新草稿共用单人的制作额度和设置边界。
app.use('/api/*', async (c, next) => {
  if (c.req.method !== 'POST') return next()
  const legacyTask = ['/api/episode/collect', '/api/episode/generate'].includes(c.req.path)
  const settings = c.req.path === '/api/settings' || c.req.path === '/api/settings/anchor-cache/clear'
  if (!legacyTask && !settings) return next()
  if (legacyEditing || drafts.isBusy()) {
    const busyMessage = c.req.path === '/api/settings/anchor-cache/clear'
      ? '当前有制作任务运行中，请完成后再清理。'
      : '已有节目任务正在运行。'
    return c.json({ error: busyMessage }, 409)
  }
  legacyEditing = true
  try { await next() }
  finally { if (settings || c.res.status !== 202) legacyEditing = false }
})
const videoKey = await mountEpisode(app, directory, assets, start, duration, {}, {
  async activityChanged(_activity, running) { legacyEditing = running },
})
const drafts = await mountDrafts(app, {
  directory,
  legacyBusy: () => legacyEditing,
  async createRuntime(child, draftDirectory, activityChanged) {
    await mountEpisode(child, draftDirectory, assets,
      (command, id, args, key) => startIn(draftDirectory, command, id, args, key), duration, {},
      { settingsDirectory: directory, activityChanged })
  },
})

const studioPage = serveStatic({ root: './dist/workbench/web', path: 'index.html' })
app.get('/episodes/:id', async (c, next) => {
  if (!drafts.folder(c.req.param('id'))) return c.notFound()
  await next()
}, studioPage)

/** 上传使用随机文件名，浏览器路径和原始文件名不参与服务器路径解析。 */
app.post('/api/media', bodyLimit({ maxSize: 128 * 1024 * 1024 }), async c => {
  const extension = c.req.query('ext')?.toLowerCase() ?? ''
  if (!allowedUploads.test(extension)) return c.json({ error: '文件类型不受支持。' }, 400)
  const id = `${randomUUID()}.${extension}`
  const contents = await c.req.arrayBuffer()
  if (!contents.byteLength) return c.json({ error: '文件为空。' }, 400)
  await writeFile(join(directory, id), Buffer.from(contents), { mode: 0o600 })
  return c.json({ id })
})

/** 媒体仅按已知类型返回，并支持播放器常用的字节范围读取。 */
async function serveMedia(c: Context, mediaDirectory: string, id: string) {
  if (!mediaId.test(id)) return c.notFound()
  const contentTypes: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  }
  const type = contentTypes[extname(id)]
  if (!type) return c.notFound()
  const path = join(mediaDirectory, id)
  const file = await stat(path).catch(() => null)
  if (!file?.isFile()) return c.notFound()
  c.header('Content-Type', type)
  c.header('Accept-Ranges', 'bytes')
  const requested = c.req.header('range')
  const range = /^bytes=(\d+)-(\d*)$/.exec(requested ?? '')
  const beginning = range ? Number(range[1]) : 0
  const end = range?.[2] ? Math.min(Number(range[2]), file.size - 1) : file.size - 1
  if ((requested && !range) || beginning > end || !Number.isSafeInteger(beginning)) {
    c.header('Content-Range', `bytes */${file.size}`)
    return c.body(null, 416)
  }
  c.header('Content-Length', String(end - beginning + 1))
  if (range) c.header('Content-Range', `bytes ${beginning}-${end}/${file.size}`)
  return c.body(Readable.toWeb(createReadStream(path, { start: beginning, end })) as ReadableStream, range ? 206 : 200)
}

app.get('/api/media/:id', c => serveMedia(c, directory, c.req.param('id')))
app.get('/api/episodes/:draftId/media/:id', async c => {
  const draftDirectory = drafts.folder(c.req.param('draftId'))
  if (!draftDirectory) return c.notFound()
  return serveMedia(c, draftDirectory, c.req.param('id'))
})

app.post('/api/jobs/:command', bodyLimit({ maxSize: 32 * 1024 }), async c => {
  const command = c.req.param('command')
  if (!['prepare', 'generate', 'resume', 'export'].includes(command)) return c.notFound()
  const input = await c.req.json().catch(() => null)
  if (!input || typeof input !== 'object') return c.json({ error: '请求参数无效。' }, 400)
  if (command === 'prepare' || command === 'generate') {
    const speed = input.speed
    if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2 ||
      typeof input.audio !== 'string' || !audioId.test(input.audio)) return c.json({ error: '请上传配音并设置有效语速。' }, 400)
    const args = ['--audio', join(directory, input.audio), '--speed', String(speed)]
    if (command === 'generate') {
      if (!videoKey() && !process.env.KIE_API_KEY?.trim()) return c.json({ error: '本机缺少视频生成密钥。' }, 503)
      if (typeof input.image !== 'string' || !imageId.test(input.image) ||
        typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 5000) {
        return c.json({ error: '请提供主播图和表演提示词。' }, 400)
      }
      args.push('--image', join(input.image === 'cat.jpg' || input.image === 'dog.jpg' ? assets : directory, input.image), `--prompt=${input.prompt}`)
    }
    if (command === 'generate' && input.id !== undefined &&
      (typeof input.id !== 'string' || !clipId.test(input.id) || !input.id.endsWith('.mp4'))) {
      return c.json({ error: '任务编号无效。' }, 400)
    }
    const id = command === 'generate' && typeof input.id === 'string' ? input.id : `${randomUUID()}.${command === 'prepare' ? 'wav' : 'mp4'}`
    if (command === 'generate' && (await stat(join(directory, `${id}.task`)).catch(() => null) || jobs.has(id))) {
      return c.json({ id }, 202)
    }
    void start(command, id, args).catch(() => {})
    return c.json({ id }, 202)
  }
  if (command === 'resume') {
    const id = input.id
    if (typeof id !== 'string' || !clipId.test(id) || !id.endsWith('.mp4')) return c.json({ error: '任务编号无效。' }, 400)
    if (jobs.get(id)?.state === 'running') return c.json({ id }, 202)
    if (!await stat(join(directory, `${id}.task`)).catch(() => null)) return c.json({ error: '找不到任务收据。' }, 404)
    void start(command, id, []).catch(() => {})
    return c.json({ id }, 202)
  }
  const clips: unknown = input.clips
  if (!Array.isArray(clips) || !clips.length || clips.length > 30 ||
    !clips.every(id => typeof id === 'string' && clipId.test(id)) ||
    (input.source !== undefined && (typeof input.source !== 'string' || input.source.length > 320)) ||
    (input.subtitles && (typeof input.subtitles !== 'string' || !subtitleId.test(input.subtitles)))) {
    return c.json({ error: '请提供 1–30 个视频片段和可选 SRT 字幕。' }, 400)
  }
  const args = input.subtitles ? ['--subtitles', join(directory, input.subtitles)] : []
  if (input.source) args.push(`--source=${input.source}`)
  const id = `${randomUUID()}.mp4`
  void start(command, id, [...args, ...clips.map(clip => join(directory, clip))]).catch(() => {})
  return c.json({ id }, 202)
})

app.get('/api/jobs/:id', async c => {
  const id = c.req.param('id')
  if (!mediaId.test(id)) return c.notFound()
  const job = jobs.get(id)
  if (job?.state === 'failed') {
    const receipt = await stat(join(directory, `${id}.task`)).catch(() => null)
    return c.json({ ...job, recoverable: Boolean(receipt) })
  }
  if (job) return c.json(job)
  if (await stat(join(directory, id)).catch(() => null)) return c.json({ state: 'done' })
  return c.json({ state: 'failed', error: '当前服务没有运行此任务。可尝试恢复已提交的主播镜头。' })
})

app.onError((error, c) => {
  const name = error instanceof Error ? error.name : typeof error
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
  console.error('[mengcast-workbench] http.error', c.req.method, c.req.path, name, code ?? '')
  void studioLog(directory, 'http.error', { method: c.req.method, path: c.req.path, name, code: code ?? null })
  return c.json({ error: '本地工作台执行失败，请查看后台日志。' }, 500)
})
serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => {
  void studioLog(directory, 'studio.started', { port })
  console.log(`萌宠联播工作台 http://${address}`)
})
