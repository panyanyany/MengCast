import { createHash } from 'node:crypto'
import { parse, type DefaultTreeAdapterTypes } from 'parse5'
import {
  EditorialBodyLimitError, editorialNetwork, editorialPageLimit, limitedBody, publicHttps,
  readEditorialPage, requestPublic, responseContentType, type DiscoveryDependencies,
} from './editorial-http.ts'
import { callEditorialProviders, editorialHttpError, EditorialProviderError, type EditorialProviderOptions } from './editorial-retry.ts'

export { EditorialBodyLimitError, editorialNetwork, limitedBody, readEditorialPage, requestPublic, type DiscoveryDependencies }

export type EditorialMedia = {
  id: string
  kind: 'image' | 'video'
  url: string
  source: string
  title: string
  license: 'unknown' | 'allowed' | 'prohibited'
  licenseEvidence?: string
  published?: string
  caption?: string
  createdAt?: string
  capturedAt?: string
}

/** 保留未配置服务商的旧工作台行为，并拒绝未知的服务商名称。 */
export function parseSearchProvider(value: string | undefined): 'brave' | 'scrappa' | undefined {
  if (!value || value === 'brave') return 'brave'
  if (value === 'scrappa') return 'scrappa'
  return undefined
}

export type SearchConfig = { apiKey: string; provider?: 'brave' | 'scrappa' }
type SearchOptions = { fallbacks?: readonly SearchConfig[]; onAttempt?: EditorialProviderOptions['onAttempt'] }
type Element = DefaultTreeAdapterTypes.Element
type MediaContext = Pick<EditorialMedia, 'caption' | 'createdAt' | 'capturedAt'>
type PageMedia = Pick<EditorialMedia, 'kind' | 'url' | 'license' | 'licenseEvidence'> & MediaContext
type Rights = Pick<PageMedia, 'license' | 'licenseEvidence'>

const pageLimit = editorialPageLimit
const mediaLimit = 33_554_432
const sourceLinkLimit = 16
const searchEndpoint = 'https://api.search.brave.com/res/v1/web/search'
const acceptedImage = new Set(['image/jpeg', 'image/png', 'image/webp'])
const acceptedVideo = new Set(['video/mp4', 'video/webm', 'video/quicktime'])

/** 解析 PNG、JPEG 和 WebP 字节头中的真实像素宽高，用于拦截低清缩略图。 */
export function editorialImageDimensions(bytes: Uint8Array, contentType: string): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (contentType === 'image/png') {
    if (bytes.length < 24 || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return
    const width = view.getUint32(16, false)
    const height = view.getUint32(20, false)
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  if (contentType === 'image/jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return
    let offset = 2
    while (offset + 4 <= bytes.length) {
      while (offset < bytes.length && bytes[offset] !== 0xff) offset++
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset >= bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) break
      const length = view.getUint16(offset, false)
      if (length < 2 || offset + length > bytes.length) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && length >= 7) {
        const height = view.getUint16(offset + 3, false)
        const width = view.getUint16(offset + 5, false)
        return width > 0 && height > 0 ? { width, height } : undefined
      }
      offset += length
    }
    return
  }
  if (contentType === 'image/webp' && bytes.length >= 30) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff
      const height = view.getUint16(28, true) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : undefined
    }
  }
}

/** 拒绝伪装为媒体的网页或播放列表，后续由解码器验证完整容器。 */
function hasMediaSignature(bytes: Buffer, type: string) {
  const fourCC = (offset: number) => bytes.toString('latin1', offset, offset + 4)
  switch (type) {
    case 'image/jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    case 'image/webp': return fourCC(0) === 'RIFF' && fourCC(8) === 'WEBP'
    case 'video/mp4':
    case 'video/quicktime': return bytes.length >= 12 && fourCC(4) === 'ftyp'
    case 'video/webm': return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    default: return false
  }
}

function attr(element: Element, name: string) {
  return element.attrs.find(item => item.name === name)?.value
}

const decorativeTags = new Set(['header', 'nav', 'aside', 'footer', 'script', 'style', 'noscript', 'template', 'iframe'])

/** 排除网页结构中明确标为隐藏或不属于文章链接的元素。 */
function decorative(element: Element) {
  return decorativeTags.has(element.tagName) || attr(element, 'hidden') !== undefined ||
    attr(element, 'aria-hidden')?.toLowerCase() === 'true' ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?=;|$)/iu.test(attr(element, 'style') ?? '')
}

function* elements(
  root: DefaultTreeAdapterTypes.ParentNode,
  insideArticle = false,
  visibleOnly = false,
  figureCaption?: string,
): Generator<[Element, boolean, string | undefined]> {
  for (const child of root.childNodes) {
    if (!('tagName' in child) || (visibleOnly && decorative(child))) continue
    const within = insideArticle || child.tagName === 'article' || child.tagName === 'main'
    // 同一 <figure> 下的 <figcaption> 作为缺少 alt 的图片或视频的图注来源。
    let nextCaption = figureCaption
    if (child.tagName === 'figure') {
      const captionNode = child.childNodes.find(
        (node): node is Element => 'tagName' in node && node.tagName === 'figcaption' && !decorative(node),
      )
      nextCaption = captionNode ? mediaCaption(visibleText(captionNode, 300)) : undefined
    }
    yield [child, within, nextCaption]
    yield* elements(child, within, visibleOnly, nextCaption)
  }
}

/** 读取有界的静态可见文本，保持中文内联标签前后的原有字距。 */
function visibleText(element: Element, limit = 160) {
  const queue: DefaultTreeAdapterTypes.Node[] = [...element.childNodes].reverse()
  let text = ''
  const maximum = Math.max(512, limit)
  for (let visited = 0; queue.length && visited < 200 && text.length < maximum; visited++) {
    const child = queue.pop()!
    if ('value' in child) text += child.value.slice(0, maximum - text.length)
    else if ('tagName' in child && !decorative(child)) {
      for (let index = child.childNodes.length - 1; index >= 0; index--) queue.push(child.childNodes[index])
    }
  }
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, limit) || undefined
}

function scopedRights(value?: string): Rights {
  const licenseEvidence = value?.trim().slice(0, 250)
  if (!licenseEvidence) return { license: 'unknown' }
  if (/\b(?:no (?:re-?use|reproduction|redistribution)|(?:must|may|do) not (?:re-?use|reproduce|redistribute))\b|禁止(?:转载|使用|复制|传播)|不得(?:转载|使用|复制|传播)/iu.test(licenseEvidence)) {
    return { license: 'prohibited', licenseEvidence }
  }
  if (/^https:\/\/creativecommons\.org\/(?:licenses\/by\/[1-4]\.0|publicdomain\/(?:zero\/1\.0|mark\/1\.0))\/?$/i.test(licenseEvidence)) {
    return { license: 'allowed', licenseEvidence }
  }
  return { license: 'unknown', licenseEvidence }
}

/** 素材说明和日期只从对应的媒体记录读取。 */
function mediaCaption(value: unknown) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, 300) || undefined : undefined
}

function mediaDate(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/u.test(value) && Number.isFinite(Date.parse(value))) {
    return value.slice(0, 35)
  }
}

/** 只处理结构化数据中的媒体对象，不将网站整体版权描述套到单张照片。 */
function structuredMedia(element: Element) {
  if (element.tagName !== 'script' || attr(element, 'type') !== 'application/ld+json') return []
  const content = element.childNodes.map(child => 'value' in child ? child.value : '').join('')
  let root: unknown
  try { root = JSON.parse(content) } catch { return [] }
  const queue: unknown[] = [root]
  const results: { kind: EditorialMedia['kind']; url: string; rights: Rights; context: MediaContext }[] = []
  for (let i = 0; i < Math.min(queue.length, 100); i++) {
    const value = queue[i]
    if (Array.isArray(value)) {
      queue.push(...value.slice(0, 100))
      continue
    }
    if (!value || typeof value !== 'object') continue
    const entry = value as Record<string, unknown>
    for (const field of ['@graph', 'image', 'video']) if (entry[field]) queue.push(entry[field])
    const type = entry['@type']
    if ((type !== 'ImageObject' && type !== 'VideoObject') || typeof entry.contentUrl !== 'string') continue
    const notice = scopedRights(typeof entry.copyrightNotice === 'string' ? entry.copyrightNotice : undefined)
    const license = scopedRights(typeof entry.license === 'string' ? entry.license : undefined)
    const rights = notice.license === 'prohibited' || !license.licenseEvidence ? notice : license
    const context = {
      caption: mediaCaption(entry.caption) ?? mediaCaption(entry.description),
      createdAt: mediaDate(entry.dateCreated),
      capturedAt: mediaDate(entry.dateCaptured) ?? mediaDate(entry.dateRecorded),
    }
    results.push({ kind: type === 'ImageObject' ? 'image' : 'video', url: entry.contentUrl, rights, context })
  }
  return results
}

/** 读取来源页面中的媒体链接。权利状态仅使用明确针对该素材的条款。 */
function pageMedia(document: DefaultTreeAdapterTypes.ParentNode, source: URL) {
  const entries = new Map<string, PageMedia>()
  let published: string | undefined
  function add(kind: PageMedia['kind'], value?: string, rights: Rights = { license: 'unknown' }, context: MediaContext = {}, structured = false) {
    if (!value) return
    try {
      const url = publicHttps(value, source).href
      const previous = entries.get(url)
      if (!previous && entries.size >= 40) return
      const preferPrevious = previous && (
        previous.license === 'prohibited' ||
        (rights.license === 'unknown' && (previous.license === 'allowed' || !rights.licenseEvidence))
      )
      const chosenRights = preferPrevious ? previous : rights
      const [preferred, fallback] = structured ? [context, previous] : [previous, context]
      const caption = preferred?.caption ?? fallback?.caption
      const createdAt = preferred?.createdAt ?? fallback?.createdAt
      const capturedAt = preferred?.capturedAt ?? fallback?.capturedAt
      entries.set(url, {
        kind, url, license: chosenRights.license, licenseEvidence: chosenRights.licenseEvidence,
        ...(caption && { caption }),
        ...(createdAt && { createdAt }),
        ...(capturedAt && { capturedAt }),
      })
    } catch { /* 跳过不可下载的候选地址。 */ }
  }

  for (const [element, within, figureCaption] of elements(document)) {
    for (const item of structuredMedia(element)) add(item.kind, item.url, item.rights, item.context, true)
    if (element.tagName === 'meta') {
      const property = (attr(element, 'property') || attr(element, 'name'))?.toLowerCase()
      const content = attr(element, 'content')
      if (!content) continue
      if (property === 'og:image' || property === 'og:image:secure_url') add('image', content)
      if (property === 'og:video' || property === 'og:video:secure_url' || property === 'og:video:url') add('video', content)
      if (property === 'article:published_time' && Number.isFinite(Date.parse(content))) published = content.slice(0, 35)
      continue
    }
    if (!within || (element.tagName !== 'img' && element.tagName !== 'video')) continue
    const rights = scopedRights(attr(element, 'data-license'))
    const context = {
      caption: mediaCaption(attr(element, 'alt')) ?? mediaCaption(attr(element, 'aria-label')) ?? figureCaption,
      capturedAt: mediaDate(attr(element, 'data-captured-at')),
    }
    if (element.tagName === 'img') add('image', attr(element, 'data-src') || attr(element, 'src'), rights, context)
    else {
      add('video', attr(element, 'src'), rights, context)
      for (const child of element.childNodes) {
        if ('tagName' in child && child.tagName === 'source') add('video', attr(child, 'src'), rights, context)
      }
    }
  }
  return { published, media: [...entries.values()].slice(0, 12) }
}

/** 原文与网页搜索使用相同的素材 ID 和媒体元数据。 */
function sourceMedia({ media, published }: ReturnType<typeof pageMedia>, source: URL, title: string): EditorialMedia[] {
  return media.map(item => ({
    ...item, source: source.href, title: title.slice(0, 160), published,
    id: createHash('sha256').update(item.url).digest('hex').slice(0, 24),
  }))
}

/** 从已经确定的原文中登记显式链接和素材，候选链接须由后续操作再次校验后访问。 */
export async function inspectEditorialSource(address: string, deps: DiscoveryDependencies = editorialNetwork) {
  const page = await readEditorialPage(address, deps)
  if (!page) throw new Error('素材来源未提供 HTML 原文。')
  const document = parse(page.html)
  const articleLinks = new Map<string, string>()
  const otherLinks = new Map<string, string>()
  let socialTitle: string | undefined
  let htmlTitle: string | undefined
  let heading: string | undefined
  let articleText = ''
  let pageText = ''
  for (const [element, within] of elements(document, false, true)) {
    if (element.tagName === 'meta' && attr(element, 'property')?.toLowerCase() === 'og:title') {
      socialTitle ??= mediaCaption(attr(element, 'content'))?.slice(0, 160)
    } else if (element.tagName === 'title') htmlTitle ??= visibleText(element)
    else if (element.tagName === 'h1') heading ??= visibleText(element)
    if (element.tagName === 'p') {
      const previous = within ? articleText : pageText
      if (previous.length >= 16_000) continue
      const paragraph = visibleText(element, 1800)
      if (paragraph) {
        const text = (previous ? previous + ' ' + paragraph : paragraph).slice(0, 16_000)
        if (within) articleText = text
        else pageText = text
      }
    }
    if (element.tagName !== 'a') continue
    const links = within ? articleLinks : otherLinks
    const href = attr(element, 'href')
    const label = visibleText(element)
    if (!href || !label || links.size >= sourceLinkLimit) continue
    try {
      const url = publicHttps(href, page.url).href
      if (url !== page.url.href && !links.has(url)) links.set(url, label)
    } catch { /* 跳过不可登记的链接。 */ }
  }
  const title = socialTitle ?? htmlTitle ?? heading
  const links = [...(articleLinks.size ? articleLinks : otherLinks)].map(([url, label]) => ({ url, label }))
  const text = articleText || pageText
  const result = pageMedia(document, page.url)
  return { source: page.url.href, ...(title && { title }), ...(text && { text }),
    ...(result.published && { published: result.published }), links, media: sourceMedia(result, page.url, title ?? page.url.hostname) }
}

function resultEntries(value: unknown, scrappa: boolean): { title: string; url: string }[] {
  const body = value as { organic_results?: unknown; type?: string; web?: { results?: unknown } } | null
  const rows = scrappa ? body?.organic_results : body?.web?.results
  if (!Array.isArray(rows)) {
    // Brave 在没有网页命中时可省略 web，仍须是可识别的搜索响应。
    if (!scrappa && body?.type === 'search' && (body.web === undefined || body.web === null)) return []
    throw new EditorialProviderError('invalid-response')
  }
  const hits = rows.flatMap(item => {
    const url = scrappa ? item?.link : item?.url
    return typeof item?.title === 'string' && typeof url === 'string' ? [{ title: item.title, url }] : []
  }).slice(0, 5)
  if (rows.length && !hits.length) throw new EditorialProviderError('invalid-response')
  return hits
}

/** 补查一次，结果只引用实际读取到的来源页面及页面明确给出的媒体地址。 */
export async function discoverEditorialMedia(
  query: string, config: SearchConfig, deps: DiscoveryDependencies = editorialNetwork, options: SearchOptions = {},
) {
  if (!config.apiKey.trim()) throw new Error('全网搜索服务尚未配置。')
  const text = query.trim()
  if (!text || text.length > 240) throw new Error('素材搜索关键词不符合长度限制。')
  const providers = [config, ...(options.fallbacks ?? [])].map(({ provider, apiKey }) => {
    const name = parseSearchProvider(provider)
    if (!name || !apiKey.trim()) throw new EditorialProviderError('invalid-input')
    const scrappa = name === 'scrappa'
    const search = new URL(scrappa ? 'https://scrappa.co/api/search' : searchEndpoint)
    search.searchParams.set(scrappa ? 'query' : 'q', text)
    search.searchParams.set(scrappa ? 'amount' : 'count', '5')
    return {
      name,
      async request(signal: AbortSignal) {
        const response = await deps.search(search, {
          headers: { accept: 'application/json', [scrappa ? 'X-API-KEY' : 'X-Subscription-Token']: apiKey },
          redirect: 'error',
          signal,
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          throw editorialHttpError(response)
        }
        try { return resultEntries(JSON.parse((await limitedBody(response, pageLimit)).toString('utf8')), scrappa) }
        catch { throw new EditorialProviderError('invalid-response') }
      },
    }
  })
  const { value: results } = await callEditorialProviders(providers, { timeoutMs: 50_000, onAttempt: options.onAttempt })
  const pages = await Promise.allSettled(results.map(async ({ title, url }) => {
    const page = await readEditorialPage(url, deps)
    if (!page) return []
    return sourceMedia(pageMedia(parse(page.html), page.url), page.url, title)
  }))
  const candidates = new Map<string, EditorialMedia>()
  const prohibited = new Set<string>()
  for (const page of pages) {
    if (page.status === 'rejected') continue
    for (const item of page.value) {
      if (item.license === 'prohibited') {
        prohibited.add(item.id)
        candidates.delete(item.id)
      } else if (!prohibited.has(item.id) && (item.license === 'allowed' || !candidates.has(item.id))) {
        candidates.set(item.id, item)
      }
    }
  }
  return [...candidates.values()].slice(0, 12)
}

/** 下载已选素材，按媒体种类和实际字节数执行同一下载边界。 */
export async function downloadEditorialMedia(candidate: EditorialMedia, deps: DiscoveryDependencies = editorialNetwork) {
  if (candidate.license === 'prohibited') throw new Error('素材明确禁止当前用途。')
  const { response } = await requestPublic(publicHttps(candidate.url), deps, candidate.kind === 'video' ? 45_000 : 20_000)
  const type = responseContentType(response)
  const accepted = candidate.kind === 'image' ? acceptedImage : acceptedVideo
  if (!accepted.has(type)) {
    await response.body?.cancel()
    throw new Error('下载内容与选定的素材类型不符。')
  }
  const bytes = await limitedBody(response, mediaLimit)
  if (!hasMediaSignature(bytes, type)) throw new Error('下载素材的文件签名与声明类型不符。')
  return { bytes, contentType: type }
}
