import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { useSession } from './session'

export type RemoteDataSnapshot<T> = {
  status: 'loading' | 'success' | 'error'
  data: T | undefined
  refreshing: boolean
  stale: boolean
  error: unknown
}

// 一个实例只属于一个账号、身份代次和资源，不跨身份复用数据。
export function createRemoteDataController<T>(identityKey: string, load: () => Promise<T>) {
  let snapshot: RemoteDataSnapshot<T> = { status: 'loading', data: undefined, refreshing: false, stale: false, error: null }
  let request = 0
  let loaded = false
  const listeners = new Set<() => void>()

  // 稳定快照满足 React 外部存储读取约定，只有可观察状态变化才发布新引用。
  function publish(next: RemoteDataSnapshot<T>) {
    snapshot = next
    for (const listener of listeners) listener()
  }

  async function refresh() {
    const current = ++request
    publish({ ...snapshot, refreshing: true })
    try {
      const data = await load()
      if (current !== request) return
      loaded = true
      publish({ status: 'success', data, refreshing: false, stale: false, error: null })
    } catch (error) {
      if (current === request) publish({ ...snapshot, status: loaded ? 'success' : 'error', refreshing: false, stale: loaded, error })
      // 即使请求已过期，也把原异常交给调用边界记录，不能伪装成成功。
      throw error
    }
  }

  return {
    identityKey,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
  }
}

// resource 必须包含影响查询的参数；身份变化在本次渲染即切换到空快照，不等 effect 清数据。
export function useRemoteData<T>(resource: string, load: () => Promise<T>) {
  const session = useSession()
  const key = JSON.stringify([session.user?.id ?? null, session.identityEpoch, resource])
  const scope = useMemo(() => {
    // 每个身份实例持有自己的加载器，旧实例不读取新账号的闭包。
    const loader = { current: load }
    const store = createRemoteDataController(key, () => loader.current())
    return { loader, store, initial: store.getSnapshot() }
    // 仅同一资源实例更新加载器；每次 render 的函数新引用不应触发重取。
  }, [key])
  scope.loader.current = load
  const getServerSnapshot = useCallback(() => scope.initial, [scope])
  const snapshot = useSyncExternalStore(scope.store.subscribe, scope.store.getSnapshot, getServerSnapshot)
  const enabled = session.status === 'authenticated' && !session.stale
  const refresh = useCallback(async () => {
    if (enabled) await scope.store.refresh()
  }, [scope, enabled])

  useEffect(() => {
    if (enabled) void scope.store.refresh().catch((error) => console.error('remote data load failed', error))
  }, [scope, enabled])

  return { ...snapshot, refresh, enabled }
}
