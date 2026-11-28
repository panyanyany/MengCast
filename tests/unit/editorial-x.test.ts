import { describe, expect, it, vi } from 'vitest'
import { EditorialProviderError } from '../../scripts/editorial-retry.ts'
import { collectEditorialX, createScrappaXProvider, type EditorialXPost } from '../../scripts/editorial-x.ts'

const originalId = '1234567890123456789'
const continuedId = '1234567890123456790'
const replyId = '1234567890123456791'

describe('X 公开素材', () => {
  it.each(['tweets', 'thread'])('分开取得原帖、自续帖和回复，兼容 %s 线程字段', async (threadField) => {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input))
      expect(url.origin).toBe('https://scrappa.co')
      expect(url.searchParams.get('id')).toBe(originalId)
      expect(new Headers(init?.headers).get('X-API-KEY')).toBe('test-key')
      expect(init?.redirect).toBe('error')
      if (url.pathname === '/api/x-twitter/tweet') return Response.json({
        tweet: { id: originalId, text: '原帖', author: { screen_name: 'example', name: '示例' },
          created_at: '2026-03-05T09:20:00Z', media: [{ type: 'photo', url: 'https://pbs.twimg.com/media/example.jpg' }] },
      })
      if (url.pathname === '/api/x-twitter/tweet/thread') return Response.json({
        id: originalId, thread: { code: 200, [threadField]: [{ id: originalId, text: '原帖' }, { id: continuedId, text: '续帖' }] },
      })
      expect(url.pathname).toBe('/api/x-twitter/tweet/conversation')
      if (!url.searchParams.has('cursor')) return Response.json({ results: [{ id: replyId, text: '第一条回复' }], cursor: 'opaque-page-2' })
      expect(url.searchParams.get('cursor')).toBe('opaque-page-2')
      return Response.json({ results: [{ id: replyId, text: '重复回复' }], cursor: 'opaque-page-3' })
    })

    const result = await collectEditorialX('https://x.com/example/status/' + originalId + '?s=20', [
      createScrappaXProvider({ apiKey: 'test-key' }, fetcher),
    ])
    expect(result).toMatchObject({
      id: originalId, source: 'https://x.com/example/status/' + originalId,
      original: { status: 'complete', provider: 'scrappa', post: { id: originalId, text: '原帖',
        publishedAt: '2026-03-05T09:20:00.000Z', media: [{ kind: 'image', url: 'https://pbs.twimg.com/media/example.jpg' }] } },
      thread: { status: 'complete', posts: [{ id: originalId }, { id: continuedId }] },
      replies: { status: 'partial', pages: 2, hasMore: true, posts: [{ id: replyId, text: '第一条回复' }] },
    })
    expect(result.replies.posts).toHaveLength(1)
  })

  it('回复切换供应商时重新分页，保留原帖和已取得的回复', async () => {
    const makePost = (id: string): EditorialXPost => ({ id, text: id, url: 'https://x.com/i/web/status/' + id })
    const replyFallback = vi.fn(async (_id: string, cursor: string | undefined) => {
      expect(cursor).toBeUndefined()
      return { posts: [makePost(replyId), makePost(continuedId)] }
    })
    const result = await collectEditorialX(originalId, [{
      name: 'primary',
      original: async () => makePost(originalId),
      thread: async () => { throw new EditorialProviderError('credentials', { status: 403 }) },
      replies: async (_id, cursor) => {
        if (cursor) throw new EditorialProviderError('unavailable', { status: 404 })
        return { posts: [makePost(replyId)], nextCursor: 'primary-next' }
      },
    }, { name: 'secondary', replies: replyFallback }])

    expect(result.original).toMatchObject({ status: 'complete', post: { id: originalId } })
    expect(result.thread).toMatchObject({ status: 'failed', error: { code: 'credentials', status: 403 }, posts: [] })
    expect(result.replies).toMatchObject({
      status: 'partial', providers: ['primary', 'secondary'], pages: 2, hasMore: true,
      posts: [{ id: replyId }, { id: continuedId }],
    })
  })

  it('第二页失败时保留第一页并记录安全错误分类', async () => {
    const result = await collectEditorialX(originalId, [{
      name: 'primary',
      replies: async (_id, cursor) => {
        if (cursor) throw new EditorialProviderError('credentials', { status: 403 })
        return { posts: [{ id: replyId, url: 'https://x.com/i/web/status/' + replyId, text: '回复' }], nextCursor: 'next' }
      },
    }])
    expect(result.replies).toMatchObject({
      status: 'partial', pages: 1, hasMore: true, posts: [{ id: replyId }], error: { code: 'credentials', status: 403 },
    })
  })

  it('拒绝冒充 X 的地址，正常返回的空回复不触发备用', async () => {
    const replies = vi.fn(async () => ({ posts: [] }))
    const fallback = vi.fn(async () => ({ posts: [] }))
    const providers = [{ name: 'primary', replies }, { name: 'secondary', replies: fallback }]
    await expect(collectEditorialX('https://x.com.example.org/example/status/' + originalId, providers))
      .rejects.toMatchObject({ code: 'invalid-input' })
    expect(replies).not.toHaveBeenCalled()
    expect((await collectEditorialX(originalId, providers)).replies).toMatchObject({
      status: 'complete', provider: 'primary', pages: 1, hasMore: false, posts: [],
    })
    expect(fallback).not.toHaveBeenCalled()
  })
})
