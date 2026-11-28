import { execFileSync } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const h3Endpoint = 'https://api.foxaihub.com/api/v2/aigc/task'
const kieApiBase = 'https://api.kie.ai'
const kieUploadEndpoint = 'https://kieai.redpandaai.co/api/file-base64-upload'
const kiePrimaryModel = 'magi-2/reference-to-video'
const kieFallbackModel = 'bytedance/seedance-2-5-flash'
const maxPollAttempts = 120
const usage = `用法
  pnpm mengcast prepare --audio 原始配音.wav --speed 1.5 --out 镜头.wav
  pnpm mengcast generate --image 主播.jpg --audio 原始配音.wav --speed 1.5 --prompt 表演说明 --out 镜头.mp4
  pnpm mengcast resume --out 镜头.mp4
  pnpm mengcast export --out 节目.mp4 [--subtitles 字幕.srt] [--source 原文链接]… 片段1.mp4 片段2.mp4`

/** 未显式指定倍速时，CLI 使用同一份工作台设置。 */
async function defaultSpeechSpeed(): Promise<number> {
  try {
    const settingsPath = join(process.env.MENGCAST_WORKBENCH_DIR || '.local/mengcast-workbench', 'settings.json')
    const config = JSON.parse(await readFile(settingsPath, 'utf8'))
    return config?.speechSpeed ?? 1
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 1
    throw new Error('无法读取工作台默认语速，请检查设置或显式传入 --speed。', { cause: error })
  }
}

/** 调用媒体工具，失败时输出截断后的工具错误流并报告阶段和退出状态。 */
function media(tool: 'ffmpeg' | 'ffprobe', args: string[], cwd?: string) {
  try {
    return execFileSync(tool, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    const rawStderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '') : ''
    const tail = rawStderr.trim().slice(-400)
    if (tail) console.error(`[mengcast] ${tool} failed (exit=${String(status ?? 'unknown')}): ${tail}`)
    throw new Error(`${tool} 执行失败，请检查工具安装、媒体文件和输出权限。`, { cause: error })
  }
}

/** 将原始配音变速并保留音高，补静音到目标服务商要求的整数秒范围。 */
async function prepare(source: string, speed: number, work: string, limits = { min: 3, max: 15 }) {
  const stretched = join(work, 'stretched.wav')
  const audio = join(work, 'prepared.wav')
  media('ffmpeg', [
    '-v', 'error', '-i', source, '-map', '0:a:0',
    ...(speed === 1 ? [] : ['-af', `atempo=${speed}`]),
    '-t', String(limits.max + 1), '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', stretched,
  ])
  const length = Number(media('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', stretched]).trim())
  if (!(length > 0 && length <= limits.max)) throw new Error(`变速后的配音须在 ${limits.max} 秒内，请先拆分台词。`)
  const duration = Math.max(limits.min, Math.ceil(length))
  media('ffmpeg', ['-v', 'error', '-i', stretched, '-af', 'apad', '-t', String(duration), '-c:a', 'pcm_s16le', audio])
  return { audio, duration }
}

/** 只向已配置渠道的固定地址发送服务端密钥。 */
async function taskRequest(key: string, query = '', payload?: object): Promise<unknown> {
  const response = await fetch(h3Endpoint + query, {
    method: payload ? 'POST' : 'GET',
    headers: { 'api-key': key, 'content-type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(35_000),
  }).catch(() => { throw new Error('视频服务请求失败或超时。') })
  if (!response.ok) {
    if (payload && [400, 401, 402, 413].includes(response.status)) {
      throw new SubmissionRejected(`建单被拒绝（HTTP ${response.status}）。`)
    }
    throw new Error(`视频服务返回 HTTP ${response.status}。`)
  }
  return response.json().catch(() => { throw new Error('视频服务返回了无法读取的响应。') })
}

class SubmissionRejected extends Error {}
class TaskFailed extends Error {}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

/** 向 Kie.ai 固定接口发起建单或查询，严格校验响应中的业务 code。 */
async function kieRequest(key: string, path: string, payload?: object): Promise<Record<string, unknown>> {
  const response = await fetch(kieApiBase + path, {
    method: payload ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${key}`,
      ...(payload && { 'content-type': 'application/json' }),
    },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(35_000),
  }).catch(() => { throw new Error('视频服务请求失败或超时。') })
  if (!response.ok) {
    if (payload && [400, 401, 402, 413, 422].includes(response.status)) {
      throw new SubmissionRejected(`建单被拒绝（HTTP ${response.status}）。`)
    }
    throw new Error(`视频服务返回 HTTP ${response.status}。`)
  }
  const body = record(await response.json().catch(() => { throw new Error('视频服务返回了无法读取的响应。') }))
  const code = typeof body.code === 'number' ? body.code : undefined
  if (code !== undefined && code !== 200) {
    if (payload && [400, 401, 402, 422, 429, 433, 455, 500, 501, 505].includes(code)) {
      throw new SubmissionRejected(`建单被拒绝（HTTP ${code}）。`)
    }
    throw new Error(`视频服务返回 HTTP ${code}。`)
  }
  return body
}

/** 将本机参考图或配音以 Base64 上传至 Kie.ai 临时文件区，供多模态参考建单使用。 */
async function uploadKieFile(key: string, filePath: string, mime: string, uploadPath: string, fileName: string) {
  const base64Data = `data:${mime};base64,${(await readFile(filePath)).toString('base64')}`
  const response = await fetch(kieUploadEndpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ base64Data, uploadPath, fileName }),
    redirect: 'error',
    signal: AbortSignal.timeout(45_000),
  }).catch(() => { throw new Error('上传参考素材失败或超时。') })
  if (!response.ok) throw new Error(`上传参考素材返回 HTTP ${response.status}。`)
  const body = record(await response.json().catch(() => { throw new Error('上传服务返回了无法读取的响应。') }))
  const url = record(body.data).downloadUrl
  if (body.code !== 200 || typeof url !== 'string' || !url.startsWith('https://')) {
    throw new Error('上传参考素材失败，未取得有效文件地址。')
  }
  return url
}

/** 下载远端成片并校验确实包含视频轨后原子落盘。 */
async function downloadVideo(url: string, output: string, work: string, headers?: Record<string, string>) {
  const download = await fetch(url, {
    ...(headers && { headers }),
    signal: AbortSignal.timeout(90_000),
  }).catch(() => { throw new Error('下载视频失败，可重试 resume。') })
  if (!download.ok || !download.body) throw new Error(`下载失败（HTTP ${download.status}），可重试 resume。`)
  const temporary = join(work, 'download.mp4')
  await pipeline(Readable.from(download.body), createWriteStream(temporary)).catch(() => {
    throw new Error('写入下载文件失败，可重试 resume。')
  })
  if (!media('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', temporary]).trim()) {
    throw new Error('下载文件缺少视频轨。')
  }
  await rename(temporary, output)
}

/** 构造 Kie.ai 主选（MAGI-2 1080p）与备用（Seedance 2.5 Flash 480p）建单负载。 */
function buildKiePayload(model: string, prompt: string, imageUrl: string, audioUrl: string, duration: number) {
  if (model === kiePrimaryModel) {
    return {
      model,
      input: {
        prompt,
        reference_image_urls: [imageUrl],
        reference_audio_urls: [audioUrl],
        duration,
        aspect_ratio: '16:9',
        resolution: '1080p',
        generate_audio: true,
      },
    }
  }
  const fallbackResolution = process.env.MENGCAST_KIE_FALLBACK_RESOLUTION === '720p' ? '720p' : '480p'
  return {
    model,
    input: {
      prompt,
      reference_image_urls: [imageUrl],
      reference_audio_urls: [audioUrl],
      omni_reference_task_type: 'reference',
      duration,
      aspect_ratio: '16:9',
      resolution: fallbackResolution,
      generate_audio: true,
      output_format: 'mp4',
    },
  }
}

/** 轮询 Kie.ai 任务直到成片下载或明确失败；超时保留收据供 resume 继续查询。 */
async function resumeKie(key: string, taskId: string, output: string, work: string) {
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(taskId)) {
    throw new Error('建单结果未知。请先在服务商后台核对任务，确认后填写收据文件中的任务编号。')
  }
  for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
    const body = await kieRequest(key, `/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`)
    const task = record(body.data)
    if (task.state === 'fail') throw new TaskFailed('任务生成失败。修正输入后可使用新的输出文件重新提交。')
    if (task.state === 'success') {
      let result: Record<string, unknown> = {}
      if (typeof task.resultJson === 'string' && task.resultJson.trim()) {
        try { result = record(JSON.parse(task.resultJson)) } catch { result = {} }
      }
      const urls = Array.isArray(result.resultUrls) ? result.resultUrls : undefined
      const url = typeof urls?.[0] === 'string' ? urls[0] : undefined
      if (!url || !url.startsWith('https://')) throw new Error('服务未返回可下载的视频地址。')
      await downloadVideo(url, output, work)
      return
    }
    await delay(5_000)
  }
  throw new Error('轮询超时。可用相同输出路径运行 resume 继续查询。')
}

/** 复用已记录的任务编号查询和下载，按收据前缀区分 Kie.ai 与 H3。 */
async function resume(keys: { kie?: string; h3?: string }, receipt: string, output: string, work: string) {
  const saved = (await readFile(receipt, 'utf8')).trim()
  if (saved.startsWith('kie:')) {
    if (!keys.kie) throw new Error('缺少 KIE_API_KEY，无法恢复该镜头任务。')
    await resumeKie(keys.kie, saved.slice(4), output, work)
    return
  }
  if (!keys.h3) throw new Error('缺少 VIDEO_GENERATION_API_KEY，无法恢复该镜头任务。')
  const taskId = saved
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(taskId)) {
    throw new Error('建单结果未知。请先在服务商后台核对任务，确认后填写收据文件中的任务编号。')
  }
  for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
    const result = await taskRequest(keys.h3, `?ids=${encodeURIComponent(taskId)}`)
    const task = record(Array.isArray(result) ? result[0] : undefined)
    if (task.status === 'failed') throw new TaskFailed('任务生成失败。修正输入后可使用新的输出文件重新提交。')
    if (task.status === 'completed') {
      const url = Array.isArray(task.data) ? task.data[0] : undefined
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('服务未返回可下载的视频地址。')
      await downloadVideo(url, output, work, { 'user-agent': 'Mozilla/5.0', referer: 'https://foxaihub.com/' })
      return
    }
    await delay(5_000)
  }
  throw new Error('轮询超时。可用相同输出路径运行 resume 继续查询。')
}

/** 优先使用 MAGI-2（1080p）建单；仅当主模型明确失败且退费时自动切换至 Seedance 2.5 Flash（480p）。 */
async function generateWithKie(
  key: string,
  image: string,
  audio: string,
  prompt: string,
  duration: number,
  receipt: string,
  output: string,
  work: string,
) {
  const tag = Date.now().toString(36)
  const [imageUrl, audioUrl] = await Promise.all([
    uploadKieFile(key, image, 'image/jpeg', 'mengcast/images', `anchor-${tag}.jpg`),
    uploadKieFile(key, audio, 'audio/wav', 'mengcast/audio', `voice-${tag}.wav`),
  ])
  const models = [kiePrimaryModel, kieFallbackModel] as const
  for (const [index, model] of models.entries()) {
    const hasFallback = index < models.length - 1
    // 建单前独占或重置收据；状态未知时保留收据防止重复扣费。
    await writeFile(receipt, '提交中\n', { flag: index === 0 ? 'wx' : 'w', mode: 0o600 }).catch(() => {
      throw new Error('已有任务收据，使用 resume，或为新镜头指定不同的输出路径。')
    })
    let taskId: string
    try {
      const result = await kieRequest(key, '/api/v1/jobs/createTask', buildKiePayload(model, prompt, imageUrl, audioUrl, duration))
      const id = record(result.data).taskId
      if (typeof id !== 'string' || !id.trim()) throw new Error('建单响应缺少任务编号，请先在后台核对。')
      taskId = id.trim()
      await writeFile(receipt, `kie:${taskId}\n`)
    } catch (error) {
      if (error instanceof SubmissionRejected) {
        await rm(receipt, { force: true })
        const authOrBilling = /HTTP (?:401|402)/.test(error.message)
        if (hasFallback && !authOrBilling) {
          console.error(`主模型 ${model} 建单失败（${error.message}），自动切换备用模型 ${models[index + 1]}。`)
          continue
        }
      }
      throw error
    }
    console.log(`已通过 ${model} 建单，等待视频。`)
    try {
      await resumeKie(key, taskId, output, work)
      return
    } catch (error) {
      if (error instanceof TaskFailed) {
        await rm(receipt, { force: true })
        if (hasFallback) {
          console.error(`主模型 ${model} 生成失败（已自动退费），切换备用模型 ${models[index + 1]}。`)
          continue
        }
      }
      throw error
    }
  }
}

type ExportClipOverlay = {
  headline?: string
  station?: boolean
} | null

type ExportOverlay = {
  edition?: string
  station?: string
  clips?: ExportClipOverlay[]
}

/** 清理叠字文本并按最大字符数截断，避免长标题撑出广播信息栏。 */
function cleanOverlayText(value: unknown, maxChars: number) {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/[\p{C}\s]+/gu, ' ').trim()
  if (!cleaned) return ''
  const chars = [...cleaned]
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join('') + '…' : cleaned
}

/** 将已审镜头规范为同一规格并按参数顺序合成，保留各段的原有声画时序。 */
async function exportEpisode(
  inputs: string[],
  subtitles: string | undefined,
  output: string,
  work: string,
  sources: string[],
  overlay?: ExportOverlay,
) {
  const names: string[] = []
  const editionText = cleanOverlayText(overlay?.edition, 8) || '萌宠联播'
  const stationText = cleanOverlayText(overlay?.station, 10) || '萌宠联播'
  const hasAnyOverlay = Boolean(overlay?.clips?.some(item => item?.headline || item?.station))
  if (hasAnyOverlay) {
    await writeFile(join(work, 'edition.txt'), editionText)
    await writeFile(join(work, 'station.txt'), stationText)
  }
  for (const [index, input] of inputs.entries()) {
    const name = `clip-${index}.mp4`
    const hasAudio = media('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', input]).trim()
    const clipOverlay = overlay?.clips?.[index]
    const headline = cleanOverlayText(clipOverlay?.headline, 28)
    const videoFilters = [
      'scale=1344:768:force_original_aspect_ratio=decrease:force_divisible_by=2',
      'pad=1344:768:(ow-iw)/2:(oh-ih)/2',
      'setsar=1',
      'fps=24',
    ]
    // 主播镜头左上角叠演播室台标（用几何方块替代特殊符号，避免缺字 tofu，并避开资料图/动画左上角来源标）。
    if (clipOverlay?.station) {
      videoFilters.push(
        'drawbox=x=54:y=38:w=166:h=44:color=0x07172b@0.88:t=fill',
        'drawbox=x=54:y=38:w=4:h=44:color=0x79dfd4@0.98:t=fill',
        'drawbox=x=72:y=54:w=10:h=10:color=0x79dfd4@0.98:t=fill',
        "drawtext=textfile=station.txt:expansion=none:font='Noto Sans CJK SC':fontcolor=0xf4fbff:fontsize=23:x=94:y=48",
      )
    }
    // 字幕正上方烧录广播下栏标题条（科技简报 | 段落标题），底部留足安全间距避开烧录字幕；图卡镜头不重复叠加。
    if (headline) {
      const headlineFile = `headline-${index}.txt`
      await writeFile(join(work, headlineFile), headline)
      videoFilters.push(
        'drawbox=x=54:y=600:w=1236:h=3:color=0x79dfd4@0.96:t=fill',
        'drawbox=x=54:y=603:w=164:h=48:color=0x0d3155@0.95:t=fill',
        'drawbox=x=218:y=603:w=1072:h=48:color=0xeff6fa@0.95:t=fill',
        "drawtext=textfile=edition.txt:expansion=none:font='Noto Sans CJK SC':fontcolor=0xedfaff:fontsize=22:x=54+(164-text_w)/2:y=616",
        `drawtext=textfile=${headlineFile}:expansion=none:font='Noto Sans CJK SC':fontcolor=0x0b2035:fontsize=26:x=240:y=614`,
      )
    }
    media('ffmpeg', [
      '-v', 'error', '-i', input,
      ...(!hasAudio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono'] : []),
      '-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0',
      '-vf', videoFilters.join(','),
      // 统一各段响度至广播基准，消除不同配音或主播视频源之间的音量跳变与削波。
      '-af', hasAudio ? 'loudnorm=I=-16:TP=-1.5:LRA=11,apad' : 'apad', '-shortest', '-ar', '48000', '-ac', '1', '-c:a', 'aac',
      '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p', name,
    ], work)
    names.push(name)
  }
  // 将新闻与画面出处留在片尾。文本文件避免把链接当成滤镜表达式。
  const sourceLines = sources.flatMap(source => [...(source.match(/.{1,64}/gu) ?? []), ''])
  for (let offset = 0; offset < sourceLines.length; offset += 13) {
    const lines = sourceLines.slice(offset, offset + 13)
    await writeFile(join(work, 'source.txt'), ['资料来源', '', ...lines].join('\n'))
    const name = `source-${offset}.mp4`
    media('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x0B1725:s=1344x768:r=24',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '4',
      '-vf', "drawtext=textfile=source.txt:expansion=none:font=Noto Sans CJK SC:fontcolor=white:fontsize=25:line_spacing=12:x=82:y=88",
      '-c:a', 'aac', '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p', name,
    ], work)
    names.push(name)
  }
  await writeFile(join(work, 'clips.txt'), names.map(name => `file '${name}'\n`).join(''))
  if (subtitles) await copyFile(subtitles, join(work, 'captions.srt'))
  const temporary = join(work, 'episode.mp4')
  media('ffmpeg', [
    '-v', 'error', '-f', 'concat', '-safe', '1', '-i', 'clips.txt',
    ...(subtitles ? ['-vf', "subtitles=captions.srt:force_style='FontName=Noto Sans CJK SC,FontSize=18,PrimaryColour=&H00FFFFFF,OutlineColour=&H00091322,BackColour=&H99091322,BorderStyle=1,Outline=2,Shadow=1,MarginV=12,MarginL=56,MarginR=56'", '-c:v', 'libx264', '-preset', 'fast'] : ['-c:v', 'copy']),
    '-c:a', 'copy', '-movflags', '+faststart', temporary,
  ], work)
  await rename(temporary, output)
}

/** 分开本地配音、单镜头建单、恢复下载和整期合成四种操作。 */
async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === '--help') {
    console.log(usage)
    return
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: command === 'export', options: {
    audio: { type: 'string' }, speed: { type: 'string' }, out: { type: 'string' },
    image: { type: 'string' }, prompt: { type: 'string' }, subtitles: { type: 'string' },
    overlay: { type: 'string' }, source: { type: 'string', multiple: true },
  } })
  if (!['prepare', 'generate', 'resume', 'export'].includes(command)) throw new Error(usage)
  if (!values.out) throw new Error('请指定 --out。')
  if (values.speed !== undefined && command !== 'prepare' && command !== 'generate') {
    throw new Error('--speed 只用于 prepare 和 generate。')
  }
  const output = resolve(values.out)
  const speed = values.speed !== undefined ? Number(values.speed) :
    command === 'prepare' || command === 'generate' ? await defaultSpeechSpeed() : 1
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error('语速倍数须介于 0.5 和 2 之间。')
  if (command === 'prepare' || command === 'generate') {
    if (!values.audio) throw new Error('请用 --audio 指定原始配音。')
  }
  if (command === 'generate' && (!values.image || !values.prompt?.trim())) throw new Error('请指定 --image 和 --prompt。')
  if (command === 'export' && !positionals.length) throw new Error('请按顺序传入片段文件。')
  const sources = [...new Set((values.source ?? []).map(value => value.trim()).filter(Boolean))]
  if (sources.length > 12) throw new Error('片尾最多接受 12 条来源链接。')
  for (const source of sources) {
    const url = URL.parse(source)
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      source.length > 2048 || /\s/.test(source)) throw new Error('请提供不超过 2048 字符的 HTTP(S) 原文链接。')
  }
  const kieKey = process.env.KIE_API_KEY?.trim()
  const h3Key = process.env.VIDEO_GENERATION_API_KEY?.trim()
  if ((command === 'generate' || command === 'resume') && !kieKey && !h3Key) {
    throw new Error('缺少 KIE_API_KEY 或 VIDEO_GENERATION_API_KEY。')
  }
  await mkdir(dirname(output), { recursive: true })
  const work = await mkdtemp(join(dirname(output), '.mengcast-'))
  const receipt = `${output}.task`
  try {
    if (command === 'export') {
      const overlay = values.overlay ? JSON.parse(await readFile(resolve(values.overlay), 'utf8')) as ExportOverlay : undefined
      await exportEpisode(positionals.map(path => resolve(path)), values.subtitles && resolve(values.subtitles), output, work, sources, overlay)
    } else if (command === 'resume') {
      await resume({ kie: kieKey, h3: h3Key }, receipt, output, work)
    } else if (values.audio) {
      const limits = kieKey ? { min: 4, max: 30 } : { min: 3, max: 15 }
      const { audio, duration } = await prepare(resolve(values.audio), speed, work, limits)
      console.log(`配音语速 ${speed}×，镜头时长 ${duration} 秒。`)
      if (command === 'prepare') {
        await rename(audio, output)
      } else if (values.image) {
        const image = join(work, 'anchor.jpg')
        media('ffmpeg', ['-v', 'error', '-i', values.image, '-vf', 'scale=1344:768:force_original_aspect_ratio=decrease:force_divisible_by=2', '-frames:v', '1', '-q:v', '3', image])
        if (kieKey) {
          await generateWithKie(kieKey, image, audio, values.prompt!, duration, receipt, output, work)
        } else if (h3Key) {
          const params = {
            image: `data:image/jpeg;base64,${(await readFile(image)).toString('base64')}`,
            audio: `data:audio/wav;base64,${(await readFile(audio)).toString('base64')}`,
            prompt: values.prompt, resolution: '768p', aspect_ratio: '16:9', duration,
          }
          // 建单前独占收据路径。响应未知时保留标记，由后台核对实际是否扣费。
          await writeFile(receipt, '提交中\n', { flag: 'wx', mode: 0o600 }).catch(() => {
            throw new Error('已有任务收据，使用 resume，或为新镜头指定不同的输出路径。')
          })
          try {
            const result = record(await taskRequest(h3Key, '', { task_type: 'minimax_ia2v', params }))
            if (typeof result.task_id !== 'string') throw new Error('建单响应缺少任务编号，请先在后台核对。')
            await writeFile(receipt, result.task_id + '\n')
          } catch (error) {
            if (error instanceof SubmissionRejected) await rm(receipt)
            throw error
          }
          console.log('已建单，等待视频。')
          await resume({ h3: h3Key }, receipt, output, work)
        }
      }
    }
    console.log(`已保存 ${output}`)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : '操作失败。')
  process.exitCode = 1
})
