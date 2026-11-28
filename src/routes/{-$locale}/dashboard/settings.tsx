import { createFileRoute, useHydrated } from '@tanstack/react-router'
import { CircleCheck, Copy } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { Turnstile } from '#/components/Turnstile'
import { ErrorText, Spinner, formatDate } from '#/components/ui'
import { api, errorCode } from '#/lib/api'
import { publicApiHref } from '#/lib/public-configuration'
import { useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { useSession } from '#/lib/session'
import { useRemoteData } from '#/lib/remote-data'
import { useDashboardIdentity } from '#/lib/dashboard-identity'

export const Route = createFileRoute('/{-$locale}/dashboard/settings')({
  component: SettingsPage,
})

function SettingsPage() {
  const c = useContent()
  const s = c.settings
  const locale = useLocale()
  const lp = useLocalePath()
  const { user, signOut, status, stale, refreshing } = useSession()
  const isCurrent = useDashboardIdentity()
  const unavailable = status !== 'authenticated' || stale || refreshing
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const blocked = unavailable || deleting || signingOut
  const availability = useRef(blocked)
  availability.current = blocked
  if (!user) return null

  // 点击和异步完成都核身份；旧账号响应不得触发当前页面跳转。
  async function deleteAccount() {
    if (availability.current || !isCurrent() || confirmText !== 'DELETE') return
    setDeleting(true)
    setError(null)
    try {
      await api('/api/account', { method: 'DELETE' })
      if (isCurrent()) location.href = lp('/')
    } catch (err) {
      console.error('account deletion failed', err)
      if (isCurrent()) { setError(errorCode(err)); setDeleting(false) }
    }
  }

  // 控制器明确报告是否仍拥有退出结果，成功应用自己的退出后才导航。
  async function logout() {
    if (availability.current || !isCurrent()) return
    setSigningOut(true)
    setError(null)
    try {
      if (await signOut() === 'signed-out') location.href = lp('/')
    } catch (failure) {
      console.error('settings sign out failed', failure)
      if (isCurrent()) setError(errorCode(failure))
    } finally { if (isCurrent()) setSigningOut(false) }
  }

  return (
    <div className="max-w-2xl space-y-8">
      {error ? <div role="alert" data-testid="settings-action-failure"><ErrorText code={error} /></div> : null}
      <section className="card space-y-4 p-6">
        <h2 className="font-display text-2xl">{s.profile}</h2>
        <dl className="grid grid-cols-[140px_1fr] gap-y-3 text-sm">
          <dt className="text-muted">{s.email}</dt>
          <dd>{user.email}</dd>
          <dt className="text-muted">{s.memberSince}</dt>
          <dd>{formatDate(user.createdAt, locale)}</dd>
        </dl>
        <button
          type="button"
          className="btn-ghost"
          disabled={blocked}
          onClick={logout}
        >
          {s.signOut}
        </button>
      </section>
      <ReferralCard blocked={blocked} />
      <RedeemCard blocked={blocked} />
      <section className="card space-y-4 p-6">
        <h2 className="font-display text-2xl">{s.dataTitle}</h2>
        <p className="text-sm leading-6 text-muted">{s.dataBody}</p>
        <a href={publicApiHref('/api/account/export')} className="btn-ghost" download data-testid="export-data" aria-disabled={blocked}
          tabIndex={blocked ? -1 : undefined} onClick={event => {
            if (availability.current || !isCurrent()) event.preventDefault()
          }}>
          {s.dataButton}
        </a>
      </section>
      <section className="space-y-4 rounded-2xl border border-red-300 p-6 dark:border-red-900">
        <h2 className="font-display text-2xl text-red-700 dark:text-red-400">{s.dangerTitle}</h2>
        <p className="text-sm leading-6 text-muted">{s.dangerBody}</p>
        <label className="block space-y-1.5 text-sm">
          <span>{s.confirmLabel}</span>
          <input className="input max-w-xs" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} data-testid="delete-confirm" />
        </label>
        <button type="button" className="btn-danger" disabled={blocked || confirmText !== 'DELETE' || deleting} onClick={deleteAccount} data-testid="delete-account">
          {deleting ? <Spinner /> : null} {s.deleteButton}
        </button>
      </section>
    </div>
  )
}

type Referral = { enabled: false } | { enabled: true; url: string; rewardCredits: number; invited: number; rewarded: number; credits: number }

// 明确关闭才隐藏邀请；读取失败保留故障及重试，不能伪装成关闭。
function ReferralCard({ blocked }: { blocked: boolean }) {
  const c = useContent(), s = c.settings
  const isCurrent = useDashboardIdentity()
  const remote = useRemoteData('referral', () => api<Referral>('/api/referral'))
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const unavailable = blocked || remote.stale || remote.refreshing
  const availability = useRef(unavailable)
  availability.current = unavailable
  const failure = remote.error ? <div role="alert" data-testid="referral-failure" className="space-y-2">
    <p>{remote.stale ? c.common.refreshFailed : c.common.loadFailed}</p>
    {remote.stale ? <p>{c.common.staleData}</p> : null}
    <ErrorText code={errorCode(remote.error)} />
    <button type="button" className="underline" disabled={blocked || remote.refreshing}
      onClick={() => { if (!blocked && isCurrent()) void remote.refresh().catch(error => console.error('referral retry failed', error)) }}>
      {c.common.retry}
    </button>
  </div> : null
  const referral = remote.data
  if (!referral?.enabled) return remote.status === 'loading' ? <Spinner /> : failure
  const { url } = referral

  // 剪贴板异常可见，旧身份的完成不能更新当前账号的提示。
  async function copy() {
    if (availability.current || !isCurrent()) return
    setCopyError(null)
    try {
      await navigator.clipboard.writeText(url)
      if (isCurrent()) setCopied(true)
    } catch (error) {
      console.error('referral copy failed', error)
      if (isCurrent()) setCopyError(errorCode(error))
    }
  }

  return (
    <section className="card space-y-4 p-6" data-testid="referral-card">
      <h2 className="font-display text-2xl">{s.referralTitle}</h2>
      {failure}
      <p className="text-sm leading-6 text-muted">{s.referralBody(referral.rewardCredits)}</p>
      <div className="flex flex-wrap gap-2">
        <input className="input max-w-sm font-mono text-sm" readOnly value={url} aria-label={s.referralTitle} onFocus={(e) => e.target.select()} data-testid="referral-link" />
        <button type="button" className="btn-ghost" disabled={unavailable} onClick={copy}>
          {copied ? <CircleCheck className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />} {copied ? s.referralCopied : s.referralCopy}
        </button>
      </div>
      <ErrorText code={copyError} />
      <p className="text-sm text-muted" data-testid="referral-stats">
        {s.referralStats(referral.invited, referral.rewarded, referral.credits)}
      </p>
    </section>
  )
}

// 兑换码：成功后刷新会话里的余额；失败或成功都要换一个 Turnstile token（单次有效）
function RedeemCard({ blocked }: { blocked: boolean }) {
  const c = useContent()
  const s = c.settings
  const locale = useLocale()
  const { config, refresh } = useSession()
  const isCurrent = useDashboardIdentity()
  const hydrated = useHydrated()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ credits: number; expiresAt: string | null } | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [resetKey, setResetKey] = useState(0)
  const siteKey = config?.turnstileSiteKey ?? null
  const availability = useRef(blocked || busy)
  availability.current = blocked || busy

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (availability.current || !isCurrent()) return
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const result = await api<{ credits: number; expiresAt: string | null }>('/api/redeem', { json: { code, turnstileToken: token } })
      if (!isCurrent()) return
      setResult(result)
      setCode('')
      // 入账已确认，余额刷新单独报告，不能显示为兑换失败。
      await refresh().catch(error => console.error('redeem balance refresh failed', error))
    } catch (err) {
      console.error('redeem failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      if (isCurrent()) { setBusy(false); setToken(null); setResetKey(n => n + 1) }
    }
  }

  return (
    <section className="card space-y-4 p-6">
      <h2 className="font-display text-2xl">{s.redeemTitle}</h2>
      <p className="text-sm leading-6 text-muted">{s.redeemBody}</p>
      <form onSubmit={submit} className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <input
            className="input max-w-xs font-mono uppercase"
            required
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            placeholder="XXXX-XXXX-XXXX"
            aria-label={s.redeemTitle}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            data-testid="redeem-code"
          />
          <button type="submit" className="btn-primary" disabled={blocked || !hydrated || busy || !code.trim() || Boolean(siteKey && !token)} data-testid="redeem-submit">
            {busy ? <Spinner /> : null} {s.redeemButton}
          </button>
        </div>
        {siteKey ? <Turnstile siteKey={siteKey} onToken={setToken} resetKey={resetKey} /> : null}
      </form>
      {result ? (
        <p className="flex items-center gap-2 text-sm font-medium" data-testid="redeem-success">
          <CircleCheck className="size-5 text-emerald-600" /> {s.redeemSuccess(result.credits, result.expiresAt ? formatDate(result.expiresAt, locale) : null)}
        </p>
      ) : null}
      <ErrorText code={error} />
    </section>
  )
}
