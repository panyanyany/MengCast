import { describe, expect, it, vi } from 'vitest'
import { createRemoteDataController } from '#/lib/remote-data'

// 可控 Promise 验证请求交错，不使用不稳定的计时等待。
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

// 先证明真实异步加载能够发布数据，不能用类型或未收集测试充当红灯。
describe('账号隔离的远程数据', () => {
  it('成功加载后公开实际业务数据', async () => {
    const remote = createRemoteDataController('alice:1:videos', async () => ['video-a'])
    await remote.refresh()
    expect(remote.getSnapshot()).toMatchObject({ status: 'success', data: ['video-a'], stale: false })
  })

  it('首次错误与空成功数据分开，保留原异常', async () => {
    const failure = new Error('offline')
    const remote = createRemoteDataController('a:1:orders', async () => { throw failure })
    await expect(remote.refresh()).rejects.toBe(failure)
    expect(remote.getSnapshot()).toMatchObject({ status: 'error', data: undefined, stale: false, error: failure })
    const empty = createRemoteDataController('a:1:empty', async () => undefined)
    await empty.refresh()
    expect(empty.getSnapshot().status).toBe('success')
  })

  it('刷新失败保留该账号旧数据且恢复后清 stale', async () => {
    const pending = deferred<string[]>()
    const failure = new Error('disconnected')
    const remote = createRemoteDataController('a:1:videos', vi.fn().mockResolvedValueOnce(['a']).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(['b']))
    await remote.refresh()
    const refresh = remote.refresh()
    expect(remote.getSnapshot()).toMatchObject({ data: ['a'], refreshing: true, stale: false })
    pending.reject(failure)
    await expect(refresh).rejects.toBe(failure)
    expect(remote.getSnapshot()).toMatchObject({ status: 'success', data: ['a'], stale: true, error: failure })
    await remote.refresh()
    expect(remote.getSnapshot()).toMatchObject({ data: ['b'], stale: false, error: null })
  })

  it.each(['bob:2:videos', 'alice:2:videos', 'anonymous:3:videos', 'alice:1:billing'])('切换到 %s 立即为空，旧成功不能进入新实例', async (key) => {
    const pending = deferred<string[]>()
    const old = createRemoteDataController('alice:1:videos', vi.fn().mockResolvedValueOnce(['private-alice']).mockReturnValueOnce(pending.promise))
    await old.refresh()
    const oldRequest = old.refresh()
    const next = createRemoteDataController(key, async () => ['new-data'])
    const initial = next.getSnapshot()
    expect(initial).toMatchObject({ status: 'loading', data: undefined, stale: false })
    pending.resolve(['late-private-alice'])
    await oldRequest
    expect(next.getSnapshot()).toBe(initial)
    await next.refresh()
    expect(next.getSnapshot().data).toEqual(['new-data'])
  })

  it('离开旧账号后迟到失败不污染新账号，原异常仍交给调用方', async () => {
    const pending = deferred<string[]>()
    const old = createRemoteDataController('alice:1:videos', () => pending.promise)
    const oldRequest = old.refresh()
    const next = createRemoteDataController('bob:2:videos', async () => ['bob-video'])
    await next.refresh()
    const before = next.getSnapshot()
    const failure = new Error('late alice failure')
    pending.reject(failure)
    await expect(oldRequest).rejects.toBe(failure)
    expect(next.getSnapshot()).toBe(before)
  })

  it('同一资源只接受最新请求，过期失败仍保留原错误', async () => {
    const first = deferred<string[]>()
    const remote = createRemoteDataController('a:1:videos', vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(['latest']))
    const oldRequest = remote.refresh()
    await remote.refresh()
    const latest = remote.getSnapshot()
    const failure = new Error('old failed')
    first.reject(failure)
    await expect(oldRequest).rejects.toBe(failure)
    expect(remote.getSnapshot()).toBe(latest)
  })

  it('读取快照稳定且取消订阅后不再通知旧视图', async () => {
    const remote = createRemoteDataController('a:1:videos', async () => ['a'])
    expect(remote.getSnapshot()).toBe(remote.getSnapshot())
    const notify = vi.fn()
    const unsubscribe = remote.subscribe(notify)
    await remote.refresh()
    expect(notify).toHaveBeenCalled()
    unsubscribe()
    notify.mockClear()
    await remote.refresh()
    expect(notify).not.toHaveBeenCalled()
  })

  it('同资源迟到成功不覆盖最新数据', async () => {
    const first = deferred<string[]>()
    const remote = createRemoteDataController('a:1:videos', vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(['latest']))
    const oldRequest = remote.refresh()
    await remote.refresh()
    const latest = remote.getSnapshot()
    first.resolve(['old'])
    await oldRequest
    expect(remote.getSnapshot()).toBe(latest)
  })
})
