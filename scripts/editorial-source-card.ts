import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { EditorialStory } from './editorial-plan.ts'
import { buildBroadcastCardHtml, cardHeight, cardWidth } from './editorial-source-card-template.ts'

const exec = promisify(execFile)
const contactPattern = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)(?:\+\d(?:[ ()-]?\d){7,14}|(?:\(\d{3}\)[ -]?|\d{3}[ -])\d{3}[ -]\d{4})(?!\d)/giu

type Redaction = { start: number; end: number }
export type EditorialSummaryCard = {
  kicker?: string
  headline: string
  metric?: string
  points?: readonly string[]
}
type SourceCardInput = {
  source: EditorialStory
  excerpt: string
  output: string
  redact?: readonly Redaction[]
  summary?: EditorialSummaryCard
}

/** 清理电视图卡上的短文本字段，拒绝控制字符。 */
function cleanCardField(value: string | undefined, maxLength: number) {
  if (!value) return undefined
  const text = value.replace(/[\p{C}\s]+/gu, ' ').trim()
  return text.length && [...text].length <= maxLength ? text : undefined
}

/** 按有限列宽排版回退版 FFmpeg 文本。 */
function wrap(text: string, columns: number) {
  const lines = text.match(new RegExp(`.{1,${columns}}`, 'gu')) ?? []
  return lines.join('\n')
}

/** 按摘录内的原始字符偏移遮挡正文，标题及要点如有同一字段也一起遮挡。 */
function redactSourceText(excerpt: string, title: string, ranges: readonly Redaction[]) {
  if (ranges.length > 8) throw new Error('图卡遮挡范围过多。')
  const redactedRanges = [...ranges].sort((a, b) => a.start - b.start)
  const placeholder = '【已遮挡】'
  const parts: string[] = []
  const redactedSnippets: string[] = []
  const splitsCharacter = (index: number) => /[\uDC00-\uDFFF]/u.test(excerpt[index] ?? '')
  let previousEnd = 0
  for (const { start, end } of redactedRanges) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < previousEnd || start >= end || end > excerpt.length ||
      splitsCharacter(start) || splitsCharacter(end)) {
      throw new Error('图卡遮挡范围无效。')
    }
    const snippet = excerpt.slice(start, end)
    parts.push(excerpt.slice(previousEnd, start), placeholder)
    title = title.replaceAll(snippet, placeholder)
    redactedSnippets.push(snippet)
    previousEnd = end
  }
  parts.push(excerpt.slice(previousEnd))
  return { excerpt: parts.join(''), title, redactedRanges, redactedSnippets }
}

/** 查找原文或标题中的明确联系方式区间，供图卡与摘录统一脱敏，避免把日期识别成电话。 */
export function findContactRedactions(text: string): Redaction[] {
  return Array.from(text.matchAll(contactPattern), ({ index, 0: match }) => ({ start: index, end: index + match.length }))
}

/** 对中文要点图卡字段同步应用遮挡片段与联系方式脱敏，防止敏感信息明文印上图卡。 */
function redactCardValue(value: string | undefined, snippets: readonly string[]) {
  if (!value) return { text: undefined, redacted: false }
  const placeholder = '【已遮挡】'
  let masked = value
  for (const snippet of snippets) {
    if (snippet) masked = masked.replaceAll(snippet, placeholder)
  }
  masked = masked.replace(contactPattern, placeholder)
  return { text: masked, redacted: masked !== value }
}

/** 按需查找本机可执行的无头浏览器，用于将固定广播版式 HTML/CSS 渲染为高清 PNG。 */
async function findChromeExecutable() {
  const candidates = [
    process.env.MENGCAST_CHROME_PATH?.trim(),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((item): item is string => Boolean(item))
  for (const candidate of candidates) {
    const ok = await access(candidate, constants.X_OK).then(() => true, () => false)
    if (ok) return candidate
  }
  return undefined
}

/** 用本地 Chrome 无头模式离线截图，禁用脚本与网络请求，输出固定 1344×768 PNG。 */
async function renderWithChrome(executable: string, html: string, directory: string, image: string) {
  const htmlPath = join(directory, 'card.html')
  const profileDir = join(directory, 'chrome-profile')
  await writeFile(htmlPath, html, { mode: 0o600 })
  await exec(executable, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-extensions', '--disable-background-networking', '--no-first-run', '--disable-sync',
    '--hide-scrollbars', '--disable-javascript', '--force-device-scale-factor=1',
    `--user-data-dir=${profileDir}`,
    `--window-size=${cardWidth},${cardHeight}`,
    `--screenshot=${image}`,
    pathToFileURL(htmlPath).href,
  ], { cwd: directory, timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 })
}

/** 仅在本机无浏览器时回退 FFmpeg 渲染，并同样保持底部字幕安全区。 */
async function renderWithFfmpegFallback(options: {
  kicker: string
  headline: string
  metric?: string
  points?: readonly string[]
  quote?: string
  footer: string
  directory: string
}) {
  const style = "expansion=none:font='Noto Sans CJK SC':x=72"
  const bodyLines = options.points?.length
    ? options.points.map((item, idx) => `0${idx + 1}  ${wrap(item, 28)}`).join('\n')
    : wrap(options.quote ?? '', 36)
  const files = [
    writeFile(join(options.directory, 'kicker.txt'), options.kicker, { mode: 0o600 }),
    writeFile(join(options.directory, 'headline.txt'), wrap(options.headline, 18), { mode: 0o600 }),
    writeFile(join(options.directory, 'points.txt'), bodyLines, { mode: 0o600 }),
    writeFile(join(options.directory, 'source.txt'), options.footer, { mode: 0o600 }),
  ]
  if (options.metric) files.push(writeFile(join(options.directory, 'metric.txt'), options.metric, { mode: 0o600 }))
  await Promise.all(files)
  const layers = [
    'drawbox=x=0:y=0:w=iw:h=8:color=0x38bdf8:t=fill',
    'drawbox=x=72:y=42:w=8:h=32:color=0x2dd4bf:t=fill',
    `drawtext=textfile=kicker.txt:expansion=none:font='Noto Sans CJK SC':x=94:y=44:fontcolor=0x7dd3fc:fontsize=24`,
    `drawtext=textfile=source.txt:expansion=none:font='Noto Sans CJK SC':x=820:y=46:fontcolor=0xcbd5e1:fontsize=20`,
    `drawtext=textfile=headline.txt:${style}:y=108:fontcolor=white:fontsize=44:line_spacing=10`,
  ]
  if (options.metric) {
    layers.push(
      'drawbox=x=72:y=236:w=1200:h=106:color=0x132b47:t=fill',
      'drawbox=x=72:y=236:w=10:h=106:color=0x2dd4bf:t=fill',
      `drawtext=textfile=metric.txt:expansion=none:font='Noto Sans CJK SC':x=108:y=258:fontcolor=0x5eead4:fontsize=54`,
      `drawtext=textfile=points.txt:${style}:y=376:fontcolor=0xf1f5f9:fontsize=28:line_spacing=18`,
    )
  } else {
    layers.push(
      'drawbox=x=72:y=236:w=1200:h=2:color=0x294d6e:t=fill',
      `drawtext=textfile=points.txt:${style}:y=268:fontcolor=0xf1f5f9:fontsize=28:line_spacing=18`,
    )
  }
  await exec('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=c=0x09172e:s=${cardWidth}x${cardHeight}`,
    '-vf', layers.join(','), '-frames:v', '1', '-c:v', 'png', '-threads', '1', '-update', '1', 'card.png',
  ], { cwd: options.directory, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 })
}

/** 从程序已核实的原文生成广播级新闻图卡，页面代码、地址及素材都不会交给渲染进程执行。 */
export async function renderEditorialSourceCard(input: SourceCardInput) {
  const { source, excerpt } = input
  const url = URL.parse(source.source)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('图卡缺少有效的 HTTPS 原文来源。')
  }
  if (!input.output.endsWith('.png')) throw new Error('原文图卡必须保存为 PNG。')
  const excerptStart = source.summary.indexOf(excerpt)
  const maxExcerptChars = input.summary ? 400 : 280
  if (!excerpt.trim() || excerpt.length > 560 || [...excerpt].length > maxExcerptChars || excerptStart < 0 ||
    /[\p{C}]/u.test(excerpt)) throw new Error('图卡摘录不在已核实原文中，或无法完整展示。')

  const masked = redactSourceText(excerpt, source.title, input.redact ?? [])
  const title = masked.title.replace(/[\p{C}\s]+/gu, ' ').trim()
  const displayedTitle = [...title].slice(0, 90).join('')
  const day = /^\d{4}-\d{2}-\d{2}/u.exec(source.published)?.[0]
  const host = url.hostname.slice(0, 48)
  const footer = '来源：' + host + (day ? ' · ' + day : '')
  const output = resolve(input.output)

  let kicker: string
  let headline: string
  let metric: string | undefined
  let points: string[] | undefined
  let quote: string | undefined
  let summaryRedacted = false
  let renderedSummary: EditorialSummaryCard | undefined

  if (input.summary) {
    const maskedKicker = redactCardValue(input.summary.kicker, masked.redactedSnippets)
    const maskedHeadline = redactCardValue(input.summary.headline, masked.redactedSnippets)
    const maskedMetric = redactCardValue(input.summary.metric, masked.redactedSnippets)
    const maskedPoints = (input.summary.points ?? []).map(item => redactCardValue(item, masked.redactedSnippets))
    summaryRedacted = maskedKicker.redacted || maskedHeadline.redacted || maskedMetric.redacted || maskedPoints.some(item => item.redacted)
    kicker = cleanCardField(maskedKicker.text, 18) ?? '核心要点 · 原文核实'
    const validHeadline = cleanCardField(maskedHeadline.text, 32)
    if (!validHeadline) throw new Error('新闻图卡缺少有效的中文标题。')
    headline = validHeadline
    metric = cleanCardField(maskedMetric.text, 24)
    points = maskedPoints
      .map(item => cleanCardField(item.text, 42))
      .filter((item): item is string => Boolean(item))
      .slice(0, 3)
    renderedSummary = { kicker, headline, ...(metric && { metric }), ...(points.length && { points }) }
    if (!points.length) quote = masked.excerpt
  } else {
    kicker = masked.redactedRanges.length ? '原文摘录 · 已遮挡' : '原文摘录'
    headline = displayedTitle
    quote = masked.excerpt
  }
  const verifiedLabel = masked.redactedRanges.length || summaryRedacted ? '原文核实 · 敏感信息已遮挡' : '原文核实 · 新闻资料图卡'

  const directory = await mkdtemp(join(dirname(output), '.editorial-source-card-'))
  try {
    const image = join(directory, 'card.png')
    const chrome = await findChromeExecutable()
    if (chrome) {
      const html = buildBroadcastCardHtml({ kicker, host, day, headline, metric, points, quote, verifiedLabel })
      await renderWithChrome(chrome, html, directory, image).catch(async chromeError => {
        const name = chromeError instanceof Error ? chromeError.name : typeof chromeError
        const code = chromeError && typeof chromeError === 'object' && 'code' in chromeError ? String(chromeError.code) : ''
        console.error('[editorial-source-card] Chrome 渲染失败，已回退 FFmpeg:', name, code)
        await renderWithFfmpegFallback({ kicker, headline, metric, points, quote, footer, directory })
      })
    } else {
      await renderWithFfmpegFallback({ kicker, headline, metric, points, quote, footer, directory })
    }
    await chmod(image, 0o600)
    await rename(image, output)
  } catch (error) {
    throw new Error('原文图卡渲染失败。', { cause: error })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }

  return { source: url.href, title, published: source.published, excerpt: masked.excerpt, excerptStart,
    excerptEnd: excerptStart + excerpt.length, redactedRanges: masked.redactedRanges,
    ...(renderedSummary && { summary: renderedSummary }) }
}
