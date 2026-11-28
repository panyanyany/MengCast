import { SignInLink } from '#/lib/sign-in'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ErrorText, GoogleIcon, LocalLink, LogoMark, Spinner } from '#/components/ui'
import { api, errorCode } from '#/lib/api'
import { getContent, localeFromParam, pageHead, useContent, useLocalePath } from '#/lib/i18n'
import { safeRedirectPath } from '#/lib/redirect'
import { useSession } from '#/lib/session'

type Search = { redirect?: string; error?: string }

export const Route = createFileRoute('/{-$locale}/sign-in')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    redirect: typeof search.redirect === 'string' ? search.redirect : undefined,
    error: typeof search.error === 'string' ? search.error : undefined,
  }),
  head: ({ params }) => {
    const locale = localeFromParam(params.locale)
    const c = getContent(locale)
    const head = pageHead(locale, '/sign-in', c.meta.signInTitle, c.signIn.body)
    return { ...head, meta: [...head.meta, { name: 'robots', content: 'noindex' }] }
  },
  component: SignInPage,
})

/** 身份变化隔离旧登录请求，配置重试保留同一身份的输入。 */
function SignInPage() {
  const { user, identityEpoch } = useSession()
  const identity = JSON.stringify([user?.id ?? null, identityEpoch])
  const current = useRef(identity)
  current.current = identity
  return <SignInForm key={identity} isCurrent={() => current.current === identity} />
}

function SignInForm({ isCurrent }: { isCurrent(): boolean }) {
  const c = useContent()
  const t = c.signIn
  const lp = useLocalePath()
  const search = Route.useSearch()
  const navigate = useNavigate()
  const { user, config, loading, refreshAfterSignIn, status, stale, refreshing } = useSession()
  const unavailable = !config || status === 'loading' || status === 'error' || stale || refreshing
  const availability = useRef(unavailable)
  availability.current = unavailable
  const inFlight = useRef(false)
  const redirect = safeRedirectPath(search.redirect, lp('/dashboard'))
  const [email, setEmail] = useState('demo@example.com')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 静态HTML没有请求query，首帧必须一致；挂载后再展示OAuth回跳错误。
  useEffect(() => { setError(search.error ?? null) }, [search.error])

  useEffect(() => {
    if (user && !unavailable) void navigate({ href: redirect })
  }, [user, unavailable, redirect, navigate])

  async function devLogin(event: FormEvent) {
    event.preventDefault()
    if (availability.current || inFlight.current || !isCurrent()) return
    inFlight.current = true
    setPending(true)
    setError(null)
    try {
      await api('/api/auth/dev-login', { json: { email } })
      if (!isCurrent()) return
      // 登录已经提交；会话读取故障由全局提示恢复，不改写成登录失败。
      await refreshAfterSignIn().catch(error => console.error('sign in session refresh failed', error))
    } catch (err) {
      console.error('sign in failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      inFlight.current = false
      if (isCurrent()) setPending(false)
    }
  }

  return (
    <div className="container-page grid max-w-md place-items-center py-20">
      <div className="card w-full space-y-6 p-8 text-center">
        <LogoMark className="mx-auto size-12 text-base" />
        <div className="space-y-2">
          <h1 className="font-display text-3xl">{t.title}</h1>
          <p className="text-sm text-muted">{t.body}</p>
        </div>
        {loading || refreshing ? (
          <Spinner className="mx-auto size-5" />
        ) : unavailable ? null : config?.googleClientId ? (
          <SignInLink config={config} redirect={redirect} signInPath="/sign-in" className="btn-primary w-full py-3.5">
            <GoogleIcon /> {t.google}
          </SignInLink>
        ) : (
          <p className="text-sm text-muted">{t.notConfigured}</p>
        )}
        {config?.devLogin ? (
          <form onSubmit={devLogin} className="space-y-3 border-t border-line pt-6 text-left">
            <p className="text-xs font-semibold tracking-wide text-muted uppercase">{t.devTitle}</p>
            <label className="block space-y-1.5 text-sm">
              <span>{t.devEmail}</span>
              <input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} data-testid="dev-email" />
            </label>
            <button type="submit" className="btn-ghost w-full" disabled={unavailable || pending} data-testid="dev-login">
              {pending ? <Spinner /> : null} {t.devSubmit}
            </button>
          </form>
        ) : null}
        <ErrorText code={error} />
        <p className="text-xs text-muted">
          <LocalLink to="/terms-of-service" className="underline">
            {t.legal}
          </LocalLink>
        </p>
      </div>
    </div>
  )
}
