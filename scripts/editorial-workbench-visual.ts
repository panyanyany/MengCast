import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { discoverEditorialMedia, editorialImageDimensions, inspectEditorialSource, type SearchConfig } from './editorial-discovery.ts'
import { parseEditorialEndpoint } from './editorial-model.ts'
import type { EditorialMedia } from './editorial-plan.ts'
import type { EditorialProviderOptions } from './editorial-retry.ts'
import { findContactRedactions, renderEditorialSourceCard, type EditorialSummaryCard } from './editorial-source-card.ts'
import { createEditorialVideoExcerpt, createEditorialVisionJudge } from './editorial-video-excerpt.ts'
import { collectEditorialX, createScrappaXProvider, type EditorialXPost } from './editorial-x.ts'
import type { EditorialSourcingTools } from './editorial-visual-sourcing.ts'

const imageContentTypes: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}
const minimumImageWidth = 480
const minimumImageHeight = 270

/** 读取已缓存图片的文件头，检查真实像素尺寸是否满足电视清晰度底线。 */
async function readCachedImageDimensions(path: string) {
  const type = imageContentTypes[extname(path).toLowerCase()]
  if (!type) return undefined
  const handle = await open(path, 'r').catch(() => undefined)
  if (!handle) return undefined
  try {
    const header = Buffer.alloc(65_536)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    return editorialImageDimensions(header.subarray(0, bytesRead), type)
  } finally {
    await handle.close()
  }
}

export type EditorialTextProvider = { apiBase: string; apiKey: string; model: string }
type TextFallback = EditorialTextProvider & { vision?: boolean }
export type EditorialProviderAttempt = Parameters<NonNullable<EditorialProviderOptions['onAttempt']>>[0]
export type EditorialSourceInspector = (address: string) => Promise<Awaited<ReturnType<typeof inspectEditorialSource>> & { text?: string }>

type WorkbenchVisualOptions = {
  directory: string
  search?: SearchConfig
  braveKey?: string
  vision?: readonly EditorialTextProvider[]
  inspect?: EditorialSourceInspector
  discover?: typeof discoverEditorialMedia
  cache(media: EditorialMedia): Promise<string | undefined>
  register(id: string, filename: string, original?: string): void
  onAttempt?(operation: 'search' | 'x' | 'vision', event: EditorialProviderAttempt): void
}

/** 只从工作台的私有环境配置读取备用服务，配置错误不暴露原值。 */
export function parseEditorialTextFallbacks(value?: string): TextFallback[] {
  if (!value?.trim()) return []
  const invalid = () => new Error('文本备用供应商配置无效。')
  if (value.length > 16_384) throw invalid()
  let entries: unknown
  try { entries = JSON.parse(value) } catch { throw invalid() }
  if (!Array.isArray(entries) || entries.length > 3) throw invalid()
  return entries.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
    const { apiBase, apiKey, model, vision } = entry as Partial<Record<keyof TextFallback, unknown>>
    if (!Object.keys(entry).every(key => ['apiBase', 'apiKey', 'model', 'vision'].includes(key)) ||
      typeof apiBase !== 'string' || typeof apiKey !== 'string' || typeof model !== 'string' ||
      !apiKey.trim() || apiKey.length > 4096 || /\p{Cc}/u.test(apiKey) ||
      !model.trim() || model.length > 160 || /\p{Cc}/u.test(model) ||
      (vision !== undefined && typeof vision !== 'boolean')) throw invalid()
    if (!parseEditorialEndpoint(apiBase)) throw invalid()
    return { apiBase: apiBase.trim(), apiKey: apiKey.trim(), model: model.trim(), vision }
  })
}

/** 原帖附件保留原帖身份，线程及其他回复只作为有归因的取材线索。 */
function xMedia(post: EditorialXPost | undefined): EditorialMedia[] {
  if (!post) return []
  return (post.media ?? []).map(({ kind, url }) => ({
    id: createHash('sha256').update(url).digest('hex').slice(0, 24),
    kind, url, source: post.url,
    title: post.author?.name ? `X 帖文附件 · ${post.author.name}` : 'X 帖文附件',
    caption: post.text.slice(0, 260), published: post.publishedAt, license: 'unknown',
  }))
}

/** 工作台只执行已登记的取材动作，并把通过检查的本地文件登记到节目预览。 */
export function createEditorialWorkbenchVisual(options: WorkbenchVisualOptions): EditorialSourcingTools {
  const { directory, search } = options
  const braveKey = options.braveKey?.trim()
  const inspectSource = options.inspect ?? inspectEditorialSource
  const sources = new Map<string, ReturnType<EditorialSourceInspector>>()
  const report = (operation: 'search' | 'x' | 'vision') =>
    (event: EditorialProviderAttempt) => options.onAttempt?.(operation, event)
  const vision = options.vision?.length
    ? createEditorialVisionJudge(options.vision, undefined, { onAttempt: report('vision') }) : undefined
  const x = search?.provider === 'scrappa' ? createScrappaXProvider(search) : undefined

  function inspect(address: string) {
    const cached = sources.get(address)
    if (cached) return cached
    const result = inspectSource(address).catch(error => {
      // 瞬时网络失败不永久锁死缓存，允许后续制卡或关联页检查重新尝试。
      if (sources.get(address) === result) sources.delete(address)
      throw error
    })
    sources.set(address, result)
    return result
  }

  return {
    inspect,
    async search(query) {
      if (!search) throw new Error('未配置全网搜索服务。')
      const fallback: SearchConfig[] = search.provider === 'scrappa' && braveKey ? [{ provider: 'brave', apiKey: braveKey }] : []
      return (options.discover ?? discoverEditorialMedia)(query, search, undefined, { fallbacks: fallback, onAttempt: report('search') })
    },
    ...(x && {
      async readX(url: string) {
        const { original, thread, replies } = await collectEditorialX(url, [x], { onAttempt: report('x') })
        const posts = [
          ...(original.post ? [{ ...original.post, kind: 'original' as const }] : []),
          ...thread.posts.slice(0, 8).map(post => ({ ...post, kind: 'thread' as const })),
          ...replies.posts.slice(0, 12).map(post => ({ ...post, kind: 'reply' as const })),
        ]
        return {
          posts: posts.map(({ kind, id, url, text, author, publishedAt }) => ({ kind, id, url, text, author, publishedAt })),
          media: xMedia(original.post),
          coverage: { original: original.status, thread: thread.status, replies: replies.status,
            replyCount: replies.posts.length, replyPages: replies.pages, hasMore: replies.hasMore },
        }
      },
    }),
    async prepareMedia(media, purpose) {
      const input = await options.cache(media)
      if (!input) return { status: 'failed', reason: '未能取得可用的媒体文件。' }
      if (media.kind === 'image') {
        const dimensions = await readCachedImageDimensions(join(directory, input))
        if (dimensions && (dimensions.width < minimumImageWidth || dimensions.height < minimumImageHeight)) {
          return { status: 'failed', reason: `图片分辨率过低（${dimensions.width}×${dimensions.height}），不适合作为电视画面。` }
        }
        return { status: 'ready', media: dimensions ? { ...media, width: dimensions.width, height: dimensions.height } : media }
      }
      const id = randomUUID()
      const filename = id + '.mp4'
      const output = await createEditorialVideoExcerpt({
        input: join(directory, input), output: join(directory, filename),
        source: media.source, purpose, range: media.excerptRange, judge: vision,
      })
      if (output.status === 'pending') {
        const messages = {
          'vision-unavailable': '图像核验服务未配置或没有返回结果。',
          'evidence-insufficient': '关键帧不足以核实候选片段。',
          'unsupported-input': '原片不是支持且可核对的视频文件。',
          'invalid-range': '候选时间范围与原片不符。',
          'processing-failed': '未能生成可用的视频片段。',
        }
        return { status: 'pending', reason: messages[output.reason] }
      }
      const { startSeconds, endSeconds, evidence, reason } = output
      options.register(id, filename, input)
      return { status: 'ready', media: { ...media, id, excerptRange: { startSeconds, endSeconds, evidence, reason } } }
    },
    async prepareCard(story, excerpt, summary?: EditorialSummaryCard) {
      const page = await inspect(story.source).catch(() => undefined)
      const sourceText = page?.text?.includes(excerpt)
        ? page.text
        : story.summary.includes(excerpt)
          ? story.summary
          : undefined
      if (!sourceText) return { status: 'pending', reason: '未能在所查原文中确认该摘录。' }
      const title = page?.title ?? story.title
      const id = randomUUID()
      const filename = id + '.png'
      const result = await renderEditorialSourceCard({
        source: { ...story, title: findContactRedactions(title).reverse().reduce(
          (value, { start, end }) => value.slice(0, start) + '【已遮挡】' + value.slice(end), title,
        ), source: page?.source ?? story.source, summary: sourceText },
        excerpt, output: join(directory, filename), redact: findContactRedactions(excerpt).slice(0, 8),
        ...(summary && { summary }),
      })
      options.register(id, filename)
      return { status: 'ready', media: {
        id, kind: 'image', source: result.source, url: result.source, title: result.title, published: result.published,
        license: 'unknown', caption: summary?.headline ?? '原文摘录', sourceExcerpt: result.excerpt,
      } }
    },
  }
}
