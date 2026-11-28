export { signInHref } from './sign-in'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { api, errorCode, type ClientConfig, type PublicUser } from './api'
import { CONSENT_REQUIRED } from './consent'
import { clearDraft } from './photo-draft'
import { captureAttribution, track } from './attribution'
import { createSessionController, type SessionSnapshot } from './session-state'

type SessionState = SessionSnapshot & {
  // 兼容尚未迁移的页面守卫：首次故障不能被当成未登录。
  loading: boolean
  refresh: () => Promise<void>
  refreshAfterSignIn: () => Promise<void>
  signOut: ReturnType<typeof createSessionController>['signOut']
}

const SessionContext = createContext<SessionState | null>(null)

// 会话只在浏览器端加载（/api/me），SSR 输出未登录态，保证页面可缓存、SEO 稳定
export function SessionProvider({ children }: { children: ReactNode }) {
  const [controller] = useState(() => createSessionController({
    load: () => api<{ user: PublicUser | null; config: ClientConfig }>('/api/me'),
    logout: () => api('/api/auth/logout', { method: 'POST', json: {} }),
    onSignedOut: ownerId => { void clearDraft(ownerId) },
  }))
  // 每个 Provider 独立控制器，SSR 不请求身份数据且快照引用保持稳定。
  const [serverSnapshot] = useState(controller.getSnapshot)
  const getServerSnapshot = useCallback(() => serverSnapshot, [serverSnapshot])
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, getServerSnapshot)
  const { user, config, status, stale } = snapshot
  const { refresh, refreshAfterSignIn, signOut } = controller
  const loading = status === 'loading' || status === 'error'

  useEffect(() => {
    captureAttribution(CONSENT_REQUIRED)
    void refresh().catch((error) => console.error('session load failed', error))
  }, [refresh])

  // 新账号（创建 10 分钟内）首次出现时上报 GA4 sign_up；OAuth 跳转和 dev 登录都会走到这里
  useEffect(() => {
    if (!user || Date.now() - Date.parse(user.createdAt) > 10 * 60_000) return
    try {
      if (localStorage.getItem(`signup:${user.id}`)) return
      localStorage.setItem(`signup:${user.id}`, '1')
    } catch {
      return
    }
    track('sign_up', { method: config?.googleClientId ? 'google' : 'dev' })
  }, [user, config])

  const value = useMemo(() => ({ ...snapshot, loading, refresh, refreshAfterSignIn, signOut }), [snapshot, loading, refresh, refreshAfterSignIn, signOut])
  return (
    <SessionContext.Provider value={value}>
      {children}
      {status === 'anonymous' && !stale && !snapshot.refreshing && config?.googleClientId ? <GoogleOneTap clientId={config.googleClientId} onSignedIn={refreshAfterSignIn} /> : null}
    </SessionContext.Provider>
  )
}

export function useSession() {
  const value = useContext(SessionContext)
  if (!value) throw new Error('useSession must be used inside SessionProvider')
  return value
}

type GoogleId = {
  accounts: {
    id: {
      initialize: (options: Record<string, unknown>) => void
      prompt: () => void
      cancel: () => void
    }
  }
}

function GoogleOneTap({ clientId, onSignedIn }: { clientId: string; onSignedIn: () => Promise<void> }) {
  useEffect(() => {
    if (location.pathname.startsWith('/admin') || location.pathname.includes('sign-in')) return
    let cancelled = false
    let nonce: Promise<string | null> | null = null
    const start = async () => {
      const google = (window as unknown as { google?: GoogleId }).google
      if (cancelled || !google) return
      // 服务端签发的 nonce 同时存在 cookie 里，提交 credential 时核对，防止截获的 id_token 被重放
      const value = await nonce
      if (cancelled || !value) return
      google.accounts.id.initialize({
        client_id: clientId,
        nonce: value,
        auto_select: false,
        cancel_on_tap_outside: true,
        itp_support: true,
        use_fedcm_for_prompt: true,
        callback: async ({ credential }: { credential: string }) => {
          try {
            await api('/api/auth/google/one-tap', { json: { credential } })
            await onSignedIn()
          } catch (error) {
            const code = errorCode(error)
            // 账号问题要让用户看到原因（例如这个邮箱已绑定另一个 Google 账号），其余失败只记日志
            if (code.startsWith('account_')) location.href = `/sign-in?error=${encodeURIComponent(code)}`
            else console.error('one tap failed', error)
          }
        },
      })
      google.accounts.id.prompt()
    }
    nonce = api<{ nonce: string }>('/api/auth/google/nonce')
      .then((data) => data.nonce)
      .catch((error) => {
        console.error('one tap nonce failed', error)
        return null
      })
    const existing = document.querySelector<HTMLScriptElement>('script[data-gsi]')
    if (existing) {
      void start().catch((error) => console.error('one tap start failed', error))
    } else {
      const script = document.createElement('script')
      script.src = 'https://accounts.google.com/gsi/client'
      script.async = true
      script.dataset.gsi = '1'
      script.onload = () => void start().catch((error) => console.error('one tap start failed', error))
      document.head.appendChild(script)
    }
    return () => {
      cancelled = true
      ;(window as unknown as { google?: GoogleId }).google?.accounts.id.cancel()
    }
  }, [clientId, onSignedIn])
  return null
}
