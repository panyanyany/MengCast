import { ApiProtocolError, type ClientConfig, type PublicUser } from './api'

export type SessionSnapshot = {
  status: 'loading' | 'authenticated' | 'anonymous' | 'error'
  user: PublicUser | null
  config: ClientConfig | null
  refreshing: boolean
  stale: boolean
  error: unknown
  identityEpoch: number
}

type Dependencies = {
  load: () => Promise<{ user: PublicUser | null; config: ClientConfig }>
  logout: () => Promise<unknown>
  onSignedOut?: (ownerId: string | null) => void
}

/** 成功解码的JSON仍须满足身份契约；只有显式null表示匿名。 */
function validSession(data: unknown): data is { user: PublicUser | null; config: ClientConfig } {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
  const nullableText = (value: unknown) => value === null || typeof value === 'string'
  if (!record(data) || !record(data.config)) return false
  const { user, config } = data
  if (user !== null && (!record(user) || typeof user.id !== 'string' || !user.id
    || typeof user.email !== 'string' || !nullableText(user.name) || !nullableText(user.avatarUrl)
    || (user.role !== 'user' && user.role !== 'admin') || typeof user.credits !== 'number'
    || !Number.isFinite(user.credits) || typeof user.createdAt !== 'string')) return false
  return nullableText(config.googleClientId) && typeof config.devLogin === 'boolean'
    && typeof config.paymentProvider === 'string' && nullableText(config.turnstileSiteKey)
    && record(config.notice) && typeof config.notice.maintenance === 'boolean'
    && typeof config.notice.checkoutPaused === 'boolean' && record(config.notice.announcement)
    && Object.values(config.notice.announcement).every(value => typeof value === 'string')
}

// 控制器只发布稳定快照；订阅和网络生命周期由浏览器入口管理。
export function createSessionController(dependencies: Dependencies) {
  let snapshot: SessionSnapshot = { status: 'loading', user: null, config: null, refreshing: false, stale: false, error: null, identityEpoch: 0 }
  let request = 0
  let signInRequest = 0
  let logoutRequest = 0
  const listeners = new Set<() => void>()

  // 每次状态变更创建快照，重复读取不创建新对象，适配 useSyncExternalStore。
  function publish(next: SessionSnapshot) {
    snapshot = next
    for (const listener of listeners) listener()
  }

  async function refresh() {
    const current = ++request
    publish({ ...snapshot, refreshing: true })
    try {
      const data = await dependencies.load()
      if (current !== request) return
      if (!validSession(data)) throw new ApiProtocolError(200)
      const identityChanged = snapshot.user?.id !== data.user?.id
      publish({ status: data.user ? 'authenticated' : 'anonymous', user: data.user, config: data.config,
        refreshing: false, stale: false, error: null, identityEpoch: snapshot.identityEpoch + Number(identityChanged) })
    } catch (error) {
      // 过期请求也向调用方保留原异常，但不允许污染新账号或登出后的状态。
      if (current === request) publish({ ...snapshot, status: snapshot.config ? snapshot.status : 'error',
        refreshing: false, stale: snapshot.config !== null, error })
      throw error
    }
  }

  /** 登录已提交后立即登记身份读取；同账号重新登录也必须隔离旧退出。 */
  async function refreshAfterSignIn() {
    ++signInRequest
    await refresh()
  }

  async function signOut(): Promise<'signed-out' | 'superseded'> {
    const signIn = signInRequest, epoch = snapshot.identityEpoch, logout = ++logoutRequest
    const ownerId = snapshot.user?.id ?? null
    // 普通余额刷新不能取消成功退出；重新登录、已确认身份变化及后发退出才使旧结果失效。
    await dependencies.logout()
    if (signIn !== signInRequest || epoch !== snapshot.identityEpoch || logout !== logoutRequest) return 'superseded'
    // 反例：保留在途余额请求会让退出前读到的旧身份重新写回页面。
    ++request
    // 只有仍有效的退出才能清理旧身份；同步登记清理顺序，不等待本地存储。
    dependencies.onSignedOut?.(ownerId)
    publish({ ...snapshot, status: 'anonymous', user: null, refreshing: false, stale: false,
      error: null, identityEpoch: snapshot.identityEpoch + 1 })
    return 'signed-out'
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
    refreshAfterSignIn,
    signOut,
  }
}
