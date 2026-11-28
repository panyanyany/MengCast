import { describe, expect, it, vi } from 'vitest'
import { createSessionController } from '#/lib/session-state'
import { ApiProtocolError } from '#/lib/api'
import type { PublicUser, ClientConfig } from '#/lib/api'

const config: ClientConfig = { googleClientId: null, devLogin: true, paymentProvider: 'mock', turnstileSiteKey: null,
  notice: { maintenance: false, checkoutPaused: false, announcement: {} } }
const alice: PublicUser = { id: 'alice', email: 'alice@example.com', name: null, avatarUrl: null, role: 'user', credits: 10, createdAt: '2026-01-01' }
const bob: PublicUser = { ...alice, id: 'bob', email: 'bob@example.com' }
type Response = { user: PublicUser | null; config: ClientConfig }

// 可控异步请求观察真正的交错结果，不依赖计时器或实现内部调用次数。
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

// 首次失败必须成为可观察的错误，不能静默变成未登录或成功。
describe('会话状态控制器', () => {
  it('首次加载失败保留原异常并显示 error', async () => {
    const failure = new Error('unavailable')
    const session = createSessionController({ load: async () => { throw failure }, logout: async () => {} })
    await expect(session.refresh()).rejects.toBe(failure)
    expect(session.getSnapshot()).toMatchObject({ status: 'error', user: null, error: failure, stale: false })
  })

  it('初始化快照稳定，订阅变更可取消', async () => {
    const session = createSessionController({ load: async () => ({ user: alice, config }), logout: async () => {} })
    const initial = session.getSnapshot()
    expect(initial.status).toBe('loading')
    expect(session.getSnapshot()).toBe(initial)
    const observe = vi.fn()
    const unsubscribe = session.subscribe(observe)
    await session.refresh()
    expect(observe).toHaveBeenCalled()
    const authenticated = session.getSnapshot()
    expect(authenticated).not.toBe(initial)
    expect(session.getSnapshot()).toBe(authenticated)
    unsubscribe()
    observe.mockClear()
    await session.signOut()
    expect(observe).not.toHaveBeenCalled()
  })

  it('刷新期间保持当前数据，失败后标旧数据，恢复后清除错误', async () => {
    const pending = deferred<Response>()
    const load = vi.fn().mockResolvedValueOnce({ user: alice, config }).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ user: { ...alice, credits: 12 }, config })
    const session = createSessionController({ load, logout: async () => {} })
    await session.refresh()
    const epoch = session.getSnapshot().identityEpoch
    const refresh = session.refresh()
    expect(session.getSnapshot()).toMatchObject({ status: 'authenticated', user: alice, config, refreshing: true })
    const failure = new Error('offline')
    pending.reject(failure)
    await expect(refresh).rejects.toBe(failure)
    expect(session.getSnapshot()).toMatchObject({ status: 'authenticated', user: alice, config, stale: true, error: failure, refreshing: false })
    await session.refresh()
    expect(session.getSnapshot()).toMatchObject({ user: { credits: 12 }, stale: false, error: null, identityEpoch: epoch })
  })

  it('只有明确 null 响应清除已登录身份，匿名刷新失败仍保留已加载配置', async () => {
    const failure = new Error('failed')
    const load = vi.fn().mockResolvedValueOnce({ user: alice, config }).mockResolvedValueOnce({ user: null, config }).mockRejectedValueOnce(failure)
    const session = createSessionController({ load, logout: async () => {} })
    await session.refresh()
    const epoch = session.getSnapshot().identityEpoch
    await session.refresh()
    expect(session.getSnapshot()).toMatchObject({ status: 'anonymous', user: null, config, identityEpoch: epoch + 1 })
    await expect(session.refresh()).rejects.toBe(failure)
    expect(session.getSnapshot()).toMatchObject({ status: 'anonymous', user: null, stale: true, error: failure })
  })

  it('新账号响应先完成后旧成功响应不能覆盖', async () => {
    const older = deferred<Response>()
    const newer = deferred<Response>()
    const load = vi.fn().mockResolvedValueOnce({ user: alice, config }).mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    const session = createSessionController({ load, logout: async () => {} })
    await session.refresh()
    const epoch = session.getSnapshot().identityEpoch
    const oldRequest = session.refresh()
    const newRequest = session.refresh()
    newer.resolve({ user: bob, config })
    await newRequest
    const current = session.getSnapshot()
    expect(current).toMatchObject({ user: bob, identityEpoch: epoch + 1 })
    older.resolve({ user: alice, config })
    await oldRequest
    expect(session.getSnapshot()).toBe(current)
  })

  it('旧失败响应不能污染新账号，但调用方仍收到原异常', async () => {
    const older = deferred<Response>()
    const load = vi.fn().mockReturnValueOnce(older.promise).mockResolvedValueOnce({ user: bob, config })
    const session = createSessionController({ load, logout: async () => {} })
    const oldRequest = session.refresh()
    await session.refresh()
    const current = session.getSnapshot()
    const failure = new Error('old request failed')
    older.reject(failure)
    await expect(oldRequest).rejects.toBe(failure)
    expect(session.getSnapshot()).toBe(current)
  })

  it('登出成功使在途刷新失效，迟到身份不能复活', async () => {
    const pending = deferred<Response>()
    const load = vi.fn().mockResolvedValueOnce({ user: alice, config }).mockReturnValueOnce(pending.promise)
    const session = createSessionController({ load, logout: async () => {} })
    await session.refresh()
    const refresh = session.refresh()
    await session.signOut()
    const signedOut = session.getSnapshot()
    expect(signedOut).toMatchObject({ status: 'anonymous', user: null, stale: false, refreshing: false })
    pending.resolve({ user: alice, config })
    await refresh
    expect(session.getSnapshot()).toBe(signedOut)
  })

  it('登出失败保持原快照并拒绝原异常', async () => {
    const failure = new Error('logout failed')
    const session = createSessionController({ load: async () => ({ user: alice, config }), logout: async () => { throw failure } })
    await session.refresh()
    const before = session.getSnapshot()
    await expect(session.signOut()).rejects.toBe(failure)
    expect(session.getSnapshot()).toBe(before)
  })

  it('新请求未完成时旧请求不能提前结束 loading', async () => {
    const older = deferred<Response>()
    const newer = deferred<Response>()
    const session = createSessionController({ load: vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise), logout: async () => {} })
    const oldRequest = session.refresh()
    const newRequest = session.refresh()
    const loading = session.getSnapshot()
    older.resolve({ user: alice, config })
    await oldRequest
    expect(session.getSnapshot()).toBe(loading)
    expect(loading).toMatchObject({ status: 'loading', refreshing: true, user: null })
    newer.resolve({ user: bob, config })
    await newRequest
    expect(session.getSnapshot()).toMatchObject({ status: 'authenticated', refreshing: false, user: bob })
  })

  it('登出后迟到刷新失败仍拒绝原异常而不改变匿名快照', async () => {
    const pending = deferred<Response>()
    const session = createSessionController({ load: () => pending.promise, logout: async () => {} })
    const refresh = session.refresh()
    await session.signOut()
    const signedOut = session.getSnapshot()
    const failure = new Error('late failure')
    pending.reject(failure)
    await expect(refresh).rejects.toBe(failure)
    expect(session.getSnapshot()).toBe(signedOut)
  })
})

// 这些值均可来自成功解码的JSON；类型参数不能代替网络边界验证。
describe('会话响应结构', () => {
  const invalid = [null, [], {}, { config }, { user: false, config }, { user: {}, config },
    { user: { ...alice, id: '' }, config }, { user: { ...alice, credits: '10' }, config },
    { user: { ...alice, role: 'owner' }, config }, { user: null }, { user: null, config: {} },
    { user: null, config: { ...config, devLogin: 'true' } },
    { user: null, config: { ...config, notice: { ...config.notice, maintenance: null } } },
    { user: null, config: { ...config, notice: { ...config.notice, announcement: { en: false } } } }]

  for (const [index, response] of invalid.entries()) {
    it(`无效结构${index}首次报告协议错误，刷新失败保持身份`, async () => {
      const load = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce({ user: alice, config }).mockResolvedValueOnce(response)
      const session = createSessionController({ load, logout: async () => {} })
      await expect(session.refresh()).rejects.toBeInstanceOf(ApiProtocolError)
      expect(session.getSnapshot()).toMatchObject({ status: 'error', user: null, config: null })
      await session.refresh()
      const epoch = session.getSnapshot().identityEpoch
      await expect(session.refresh()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
      expect(session.getSnapshot()).toMatchObject({ status: 'authenticated', user: alice, config,
        stale: true, refreshing: false, identityEpoch: epoch })
    })
  }
})

// 已发出的退出不能取得更新会话的写入权；结果供UI决定是否导航。
describe('退出结果作用域', () => {
  it('Bob身份先确认时旧Alice退出不能清除Bob', async () => {
    const logout = deferred<void>()
    const session = createSessionController({ load: vi.fn().mockResolvedValueOnce({ user: alice, config })
      .mockResolvedValueOnce({ user: bob, config }), logout: () => logout.promise })
    await session.refresh()
    const pending = session.signOut()
    await session.refresh()
    const current = session.getSnapshot()
    logout.resolve()
    const result = await pending
    expect(session.getSnapshot()).toBe(current)
    expect(result).toBe('superseded')
    expect(current.user).toBe(bob)
  })

  it('重新登录后的身份读取尚未返回时也不由旧退出结束loading', async () => {
    const logout = deferred<void>(), newer = deferred<Response>()
    const session = createSessionController({ load: vi.fn().mockResolvedValueOnce({ user: alice, config })
      .mockReturnValueOnce(newer.promise), logout: () => logout.promise })
    await session.refresh()
    const pending = session.signOut(), refreshing = session.refreshAfterSignIn()
    const current = session.getSnapshot()
    logout.resolve()
    const result = await pending
    expect(session.getSnapshot()).toBe(current)
    expect(result).toBe('superseded')
    newer.resolve({ user: bob, config })
    await refreshing
    expect(session.getSnapshot().user).toBe(bob)
  })

  it.each(['completed', 'pending', 'failed'] as const)('普通余额刷新%s不能使成功退出失效', async phase => {
    const logout = deferred<void>(), balance = deferred<Response>()
    const failure = new Error('balance unavailable')
    const session = createSessionController({ load: vi.fn().mockResolvedValueOnce({ user: alice, config })
      .mockReturnValueOnce(balance.promise), logout: () => logout.promise })
    await session.refresh()
    const pending = session.signOut()
    const refreshing = session.refresh()
    // 立即观察失败，避免测试本身制造未处理拒绝。
    const refreshed = refreshing.then(() => null, error => error)
    if (phase === 'completed') { balance.resolve({ user: { ...alice, credits: 20 }, config }); await refreshing }
    if (phase === 'failed') { balance.reject(failure); expect(await refreshed).toBe(failure) }
    logout.resolve()
    expect(await pending).toBe('signed-out')
    const signedOut = session.getSnapshot()
    expect(signedOut).toMatchObject({ status: 'anonymous', user: null, stale: false, refreshing: false })
    if (phase === 'pending') balance.resolve({ user: alice, config })
    await refreshed
    expect(session.getSnapshot()).toBe(signedOut)
  })

  it('同账号重新登录也使旧退出失去写入资格', async () => {
    const logout = deferred<void>()
    const session = createSessionController({ load: async () => ({ user: alice, config }), logout: () => logout.promise })
    await session.refresh()
    const pending = session.signOut()
    await session.refreshAfterSignIn()
    const current = session.getSnapshot()
    logout.resolve()
    expect(await pending).toBe('superseded')
    expect(session.getSnapshot()).toBe(current)
  })

  it('多个退出只有最后发起者可应用，成功结果显式区分', async () => {
    const first = deferred<void>(), second = deferred<void>()
    const session = createSessionController({ load: async () => ({ user: alice, config }),
      logout: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise) })
    await session.refresh()
    const older = session.signOut(), newer = session.signOut()
    first.resolve()
    const result = await older
    expect(session.getSnapshot().user).toBe(alice)
    expect(result).toBe('superseded')
    second.resolve()
    expect(await newer).toBe('signed-out')
    expect(session.getSnapshot()).toMatchObject({ status: 'anonymous', user: null, identityEpoch: 2 })
  })
})

// 本地草稿属于退出后的辅助清理，不能决定退出是否成功，也不能由过期退出触发。
describe('退出后的草稿清理', () => {
  it('旧退出被重新登录取代后不清理新草稿', async () => {
    const logout = deferred<void>()
    const cleanup = vi.fn()
    const session = createSessionController({ load: vi.fn().mockResolvedValueOnce({ user: alice, config })
      .mockResolvedValueOnce({ user: bob, config }), logout: () => logout.promise, onSignedOut: cleanup })
    await session.refresh()
    const pending = session.signOut()
    await session.refreshAfterSignIn()
    logout.resolve()
    expect(await pending).toBe('superseded')
    expect(cleanup).not.toHaveBeenCalled()
    expect(session.getSnapshot().user).toBe(bob)
  })

  it('清理未完成也立即发布匿名状态，并将清理限定为原账号', async () => {
    const storage = deferred<void>()
    const cleanup = vi.fn(() => storage.promise)
    const session = createSessionController({ load: async () => ({ user: alice, config }),
      logout: async () => {}, onSignedOut: cleanup })
    await session.refresh()
    expect(await session.signOut()).toBe('signed-out')
    expect(session.getSnapshot()).toMatchObject({ status: 'anonymous', user: null })
    expect(cleanup).toHaveBeenCalledWith('alice')
    storage.resolve()
  })

  it('退出接口失败不清理草稿或清空身份', async () => {
    const failure = new Error('logout unavailable'), cleanup = vi.fn()
    const session = createSessionController({ load: async () => ({ user: alice, config }),
      logout: async () => { throw failure }, onSignedOut: cleanup })
    await session.refresh()
    await expect(session.signOut()).rejects.toBe(failure)
    expect(cleanup).not.toHaveBeenCalled()
    expect(session.getSnapshot().user).toBe(alice)
  })
})
