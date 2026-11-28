import { limitedBody } from './editorial-http.ts'
import { callEditorialProviders, editorialHttpError, EditorialProviderError, type EditorialProviderOptions } from './editorial-retry.ts'

export type EditorialXPost = {
  id: string
  url: string
  text: string
  author?: { handle?: string; name?: string }
  publishedAt?: string
  media?: { kind: 'image' | 'video'; url: string }[]
}

type XPage = { posts: EditorialXPost[]; nextCursor?: string }
type XBranch = 'original' | 'thread' | 'replies'
type XAttempt = Parameters<NonNullable<EditorialProviderOptions['onAttempt']>>[0] & { branch: XBranch }
type XFailure = { code: EditorialProviderError['code']; status?: number }
type XBranchStatus = { status: 'complete' | 'partial' | 'failed'; provider?: string; error?: XFailure }

export type EditorialXProvider = {
  name: string
  original?(id: string, signal: AbortSignal): Promise<EditorialXPost>
  thread?(id: string, signal: AbortSignal): Promise<EditorialXPost[]>
  replies?(id: string, cursor: string | undefined, signal: AbortSignal): Promise<XPage>
}

export type EditorialXResult = {
  id: string
  source: string
  original: XBranchStatus & { post?: EditorialXPost }
  thread: XBranchStatus & { posts: EditorialXPost[] }
  replies: XBranchStatus & { posts: EditorialXPost[]; pages: number; hasMore: boolean; providers: string[] }
}

const postId = /^[1-9]\d{0,19}$/
const handleFormat = /^[A-Za-z0-9_]{1,15}$/
const statusHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])
const statusPath = /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/([1-9]\d{0,19})(?:\/(?:photo|video)\/\d+)?\/?$/
const maxXBody = 1_048_576

/** 只接受公开 X 状态页或数字帖子 ID。原地址不会被用作携带供应商凭据的目标。 */
export function editorialXPostId(urlOrId: string): string | undefined {
  if (postId.test(urlOrId)) return urlOrId
  if (urlOrId.length > 2_048 || /\s/u.test(urlOrId)) return
  const url = URL.parse(urlOrId)
  if (url?.protocol !== 'https:' || !statusHosts.has(url.hostname) || url.username || url.password || url.port) return
  return statusPath.exec(url.pathname)?.[1]
}

function record(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>
}

function shortText(input: unknown, max: number): string | undefined {
  if (typeof input === 'string') return input.trim().slice(0, max) || undefined
}

function statusSource(id: string, handle?: string) {
  return 'https://x.com/' + (handle ?? 'i/web') + '/status/' + id
}

/** 只保留确认的字段。媒体链接仍是候选，正式使用须由现有媒体下载与核验流程检查。 */
function decodePost(input: unknown): EditorialXPost {
  const post = record(input)
  if (typeof post?.id !== 'string' || !postId.test(post.id) || typeof post.text !== 'string') {
    throw new EditorialProviderError('invalid-response')
  }
  const data = record(post.author)
  const handle = typeof data?.screen_name === 'string' && handleFormat.test(data.screen_name) ? data.screen_name : undefined
  const name = shortText(data?.name, 120)
  const date = typeof post.created_at === 'string' && post.created_at.length <= 100 ? Date.parse(post.created_at) : Number.NaN
  const media: NonNullable<EditorialXPost['media']> = []
  if (Array.isArray(post.media)) {
    for (const raw of post.media.slice(0, 8)) {
      const item = record(raw)
      const kind = item?.type === 'photo' ? 'image' : item?.type === 'video' ? 'video' : undefined
      const address = typeof item?.url === 'string' && item.url.length <= 2048 && URL.parse(item.url)
      if (kind && address && address.protocol === 'https:' && !address.username && !address.password && !address.port) {
        media.push({ kind, url: address.href })
      }
    }
  }
  return {
    id: post.id, url: statusSource(post.id, handle), text: post.text.slice(0, 12_000),
    ...((handle || name) && { author: { ...(handle && { handle }), ...(name && { name }) } }),
    ...(Number.isFinite(date) && { publishedAt: new Date(date).toISOString() }),
    ...(media.length > 0 && { media }),
  }
}

function decodePosts(input: unknown): EditorialXPost[] {
  if (!Array.isArray(input)) throw new EditorialProviderError('invalid-response')
  return input.map(decodePost)
}

/** 读取已登记的 Scrappa 路由，使用同一请求信号限制读取响应体。 */
export function createScrappaXProvider({ apiKey }: { apiKey: string }, fetcher: typeof fetch = fetch): EditorialXProvider {
  const key = apiKey.trim()

  async function read(id: string, action: '' | '/thread' | '/conversation', signal: AbortSignal, cursor?: string) {
    if (!key) throw new EditorialProviderError('credentials')
    const url = new URL('https://scrappa.co/api/x-twitter/tweet' + action)
    url.searchParams.set('id', id)
    if (cursor) url.searchParams.set('cursor', cursor)
    const response = await fetcher(url, { headers: { accept: 'application/json', 'X-API-KEY': key }, redirect: 'error', signal })
    if (!response.ok) {
      const failure = editorialHttpError(response)
      await response.body?.cancel().catch(() => {})
      throw failure
    }
    try {
      const data = record(JSON.parse((await limitedBody(response, maxXBody)).toString('utf8')))
      if (data) return data
    } catch {
      // 原始响应可能带环境信息，不保留上游错误正文。
    }
    throw new EditorialProviderError('invalid-response')
  }

  return {
    name: 'scrappa',
    async original(id, signal) {
      const data = await read(id, '', signal)
      const post = decodePost(data.tweet)
      if (post.id !== id) throw new EditorialProviderError('invalid-response')
      return post
    },
    async thread(id, signal) {
      const data = await read(id, '/thread', signal)
      const thread = record(data.thread)
      if (data.id !== id || thread?.code !== 200) throw new EditorialProviderError('invalid-response')
      // 兼容文档示例与实际服务使用的线程数组字段。
      return decodePosts(thread.tweets ?? thread.thread)
    },
    async replies(id, cursor, signal) {
      const data = await read(id, '/conversation', signal, cursor)
      if (data.cursor != null && (typeof data.cursor !== 'string' || data.cursor.length > 4_096)) {
        throw new EditorialProviderError('invalid-response')
      }
      return { posts: decodePosts(data.results), ...(data.cursor && { nextCursor: data.cursor }) }
    },
  }
}

/** 只把稳定错误分类写入草稿，程序异常或上游正文不外传。 */
function failureOf(error: unknown): XFailure {
  if (error instanceof EditorialProviderError) {
    return { code: error.code, ...(error.status !== undefined && { status: error.status }) }
  }
  return { code: 'unavailable' }
}

/** 同 ID 只留第一次取得的帖子，不覆盖已有出处。 */
function addPosts(target: Map<string, EditorialXPost>, items: readonly EditorialXPost[]) {
  for (const post of items) if (!target.has(post.id)) target.set(post.id, post)
}

/** 回复分页在切换供应商时从新链路的第一页开始，并保留此前已经取得的回复。 */
async function collectReplies(id: string, providers: readonly EditorialXProvider[], maxPages: number, options: EditorialProviderOptions): Promise<EditorialXResult['replies']> {
  const posts = new Map<string, EditorialXPost>()
  const fetchedProviders = new Set<string>()
  let start = 0
  let pages = 0
  let cursor: string | undefined
  let provider: string | undefined
  let error: XFailure | undefined
  let switchedBeforeFinishing = false
  while (pages < maxPages) {
    try {
      const response = await callEditorialProviders(providers.slice(start).flatMap((candidate, index) => {
        const request = candidate.replies
        return request ? [{ name: candidate.name, request: async (signal: AbortSignal) => ({
          page: await request(id, index === 0 ? cursor : undefined, signal), index: start + index,
        }) }] : []
      }), options)
      if (cursor && response.value.index !== start) switchedBeforeFinishing = true
      pages++
      provider = response.provider
      fetchedProviders.add(provider)
      addPosts(posts, response.value.page.posts)
      const next = response.value.page.nextCursor
      if (next && response.value.index === start && cursor === next) {
        error = { code: 'invalid-response' }
        break
      }
      start = response.value.index
      cursor = next
      if (!cursor) break
    } catch (failure) {
      error = failureOf(failure)
      break
    }
  }
  const hasMore = Boolean(cursor) || switchedBeforeFinishing
  return {
    status: pages === 0 ? 'failed' : hasMore || error ? 'partial' : 'complete',
    ...(provider && { provider }), ...(error && { error }), posts: [...posts.values()], pages,
    hasMore, providers: [...fetchedProviders],
  }
}

/** 原帖、自续帖与回复分别核验。单个分支失败不丢弃其他已经取得的公开材料。 */
export async function collectEditorialX(urlOrId: string, providers: readonly EditorialXProvider[], {
  maxReplyPages = 2, onAttempt,
}: { maxReplyPages?: number; onAttempt?: (event: XAttempt) => void } = {}): Promise<EditorialXResult> {
  const id = editorialXPostId(urlOrId)
  if (!id || !Number.isInteger(maxReplyPages) || maxReplyPages < 1 || maxReplyPages > 5) throw new EditorialProviderError('invalid-input')
  const options = (branch: XBranch): EditorialProviderOptions => ({
    onAttempt: onAttempt && (event => onAttempt({ branch, ...event })),
  })
  let original: EditorialXResult['original']
  let thread: EditorialXResult['thread']
  try {
    const result = await callEditorialProviders(providers.flatMap(({ name, original: request }) =>
      request ? [{ name, request: (signal: AbortSignal) => request(id, signal) }] : []), options('original'))
    original = { status: 'complete', provider: result.provider, post: result.value }
  } catch (error) {
    original = { status: 'failed', error: failureOf(error) }
  }
  try {
    const result = await callEditorialProviders(providers.flatMap(({ name, thread: request }) =>
      request ? [{ name, request: (signal: AbortSignal) => request(id, signal) }] : []), options('thread'))
    const posts = new Map<string, EditorialXPost>()
    addPosts(posts, result.value)
    thread = { status: 'complete', provider: result.provider, posts: [...posts.values()] }
  } catch (error) {
    thread = { status: 'failed', error: failureOf(error), posts: [] }
  }
  const replies = await collectReplies(id, providers, maxReplyPages, options('replies'))
  return { id, source: original.post?.url ?? statusSource(id), original, thread, replies }
}
