import { publicApiHref } from '#/lib/public-configuration'
import { useRouterState } from '@tanstack/react-router'
import { CircleAlert, CircleCheck, Download, Smartphone, Upload } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { STYLES, cheapestPackageCovering, defaultStyle, formatPrice, site } from '#/config/site'
import { api, errorCode, isActiveGeneration, type Generation } from '#/lib/api'
import { track } from '#/lib/attribution'
import { useCheckout } from '#/lib/checkout'
import { useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { useSession } from '#/lib/session'
import { SignInLink } from '#/lib/sign-in'
import { AiBadge, ErrorText, GoogleIcon, LocalLink, Spinner, formatDate } from './ui'

import { PhoneUploadPanel } from './PhoneUploadPanel'
import { useGeneratorDraft } from './use-generator-draft'

type Photo = { file: File; previewUrl: string; uploadId: string | null }

const POLL_MS = 3000

// styleId / onStyleChange：首页把风格状态提到外面，让 hero 标签和生成器同步；不传时生成器自己管
type GeneratorProps = { styleId?: string; onStyleChange?: (id: string) => void }

export function Generator(props: GeneratorProps = {}) {
  const { user, identityEpoch } = useSession()
  const identity = JSON.stringify([user?.id ?? null, identityEpoch])
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  const isCurrent = useCallback(() => currentIdentity.current === identity, [identity])
  // 身份变化本次渲染即换空实例；旧异步闭包仍必须在副作用前检查共享身份。
  return <IdentityGenerator key={identity} {...props} isCurrent={isCurrent} />
}

function IdentityGenerator({ styleId: controlledStyleId, onStyleChange, isCurrent }: GeneratorProps & { isCurrent: () => boolean }) {
  const c = useContent()
  const g = c.generator
  const lp = useLocalePath()
  const locale = useLocale()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { user, config, loading, status, stale, refreshing, refresh } = useSession()
  const unavailable = loading || status === 'error' || stale || refreshing
  const availability = useRef(unavailable)
  availability.current = unavailable
  const inputRef = useRef<HTMLInputElement>(null)
  const [photo, setPhoto] = useState<Photo | null>(null)
  const [uploading, setUploading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [ownStyleId, setOwnStyleId] = useState<string>(defaultStyle.id)
  const styleId = controlledStyleId ?? ownStyleId
  const selectStyle = onStyleChange ?? setOwnStyleId
  const [durationId, setDurationId] = useState<string>(site.durations[site.durations.length - 1]!.id)
  const [consent, setConsent] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [generation, setGeneration] = useState<Generation | null>(null)

  const [phoneOpen, setPhoneOpen] = useState(false)
  const clearSavedDraft = useGeneratorDraft({ ownerId: user?.id ?? null, ready: !unavailable, isCurrent,
    photo, styleId, durationId, consent, setPhoto, selectStyle, setDurationId, setConsent })
  const checkout = useCheckout()
  const entryPack = cheapestPackageCovering(1)
  const duration = site.durations.find((d) => d.id === durationId) ?? site.durations[0]!
  const shortfall = user ? Math.max(0, duration.credits - user.credits) : 0
  // 余额不足时直接在这里下单够用的最便宜积分包；没有够用的包就退回去价格页
  const coverPack = shortfall > 0 ? cheapestPackageCovering(shortfall) : undefined

  useEffect(() => () => {
    if (photo) URL.revokeObjectURL(photo.previewUrl)
  }, [photo])

  // 轮询当前任务直到结束；结束后刷新余额（失败时积分已退回）
  useEffect(() => {
    if (unavailable || !generation || !isActiveGeneration(generation)) return
    const timer = setTimeout(async () => {
      try {
        if (!isCurrent()) return
        const data = await api<{ generation: Generation }>(`/api/generations/${generation.id}`)
        if (!isCurrent()) return
        setGeneration(data.generation)
        if (!isActiveGeneration(data.generation)) await refresh().catch((error) => console.error('generation balance refresh failed', error))
      } catch (err) {
        console.error('generation poll failed', err)
        if (!isCurrent()) return
        setError(errorCode(err))
        setGeneration({ ...generation })
      }
    }, POLL_MS)
    return () => clearTimeout(timer)
  }, [generation, refresh, isCurrent, unavailable])

  async function upload(file: File) {
    if (availability.current || !isCurrent()) return
    setUploading(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const data = await api<{ upload: { id: string } }>('/api/uploads', { form })
      return isCurrent() && !availability.current ? data.upload.id : undefined
    } finally {
      if (isCurrent()) setUploading(false)
    }
  }

  async function selectFile(file: File | undefined) {
    if (!file || unavailable || !isCurrent()) return
    setError(null)
    if (!(site.upload.contentTypes as readonly string[]).includes(file.type)) return setError('unsupported_file_type')
    if (file.size > site.upload.maxBytes) return setError('file_too_large')
    const next: Photo = { file, previewUrl: URL.createObjectURL(file), uploadId: null }
    setPhoto(next)
    setGeneration(null)
    if (!user) return
    try {
      const uploadId = await upload(file)
      if (!uploadId || !isCurrent() || availability.current) return
      setPhoto((current) => (current?.file === file ? { ...current, uploadId } : current))
    } catch (err) {
      console.error('photo upload failed', err)
      if (isCurrent()) setError(errorCode(err))
    }
  }

  async function generate() {
    if (unavailable || submitting || uploading || !isCurrent()) return
    if (!photo) return setError('invalid_upload')
    setError(null)
    setSubmitting(true)
    try {
      const uploadId = photo.uploadId ?? (await upload(photo.file))
      // 旧上传完成后不能以新 cookie 身份继续创建生成任务。
      if (!uploadId || !isCurrent() || availability.current) return
      if (!photo.uploadId) setPhoto({ ...photo, uploadId })
      const data = await api<{ generation: Generation }>('/api/generations', { json: { uploadId, durationId, styleId, locale, consent } })
      if (!isCurrent()) return
      clearSavedDraft()
      track('generate_video', { style_id: styleId, duration_id: durationId, credits: data.generation.creditsCost })
      setGeneration(data.generation)
    } catch (err) {
      console.error('generation submit failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      if (isCurrent()) {
        setSubmitting(false)
        // 余额刷新独立于生成结果；故障由会话提示，不能重复刷新或变成未处理拒绝。
        await refresh().catch((error) => console.error('generation balance refresh failed', error))
      }
    }
  }

  function reset() {
    setGeneration(null)
    setError(null)
  }

  const busy = uploading || submitting || (generation !== null && isActiveGeneration(generation))

  return (
    <section
      className="card space-y-5 p-5 shadow-[0_1px_0_var(--line),0_20px_40px_-24px_rgba(0,0,0,0.25)] sm:p-6"
      aria-labelledby="generator-title"
      data-testid="generator"
    >
      {/* 标题只给读屏和大纲用：页面 H1 之后接 H2，步骤标题是 H3 */}
      <h2 id="generator-title" className="sr-only">
        {g.title}
      </h2>
      {/* 1. 照片 */}
      <section className="space-y-3">
        <StepTitle n={1}>{g.stepPhoto}</StepTitle>
        {/* 键盘与读屏从下面的按钮进入，隐藏的 input 不占 Tab 位 */}
        <input
          ref={inputRef}
          type="file"
          disabled={unavailable}
          accept={site.upload.contentTypes.join(',')}
          className="sr-only"
          tabIndex={-1}
          aria-label={g.dropTitle}
          data-testid="photo-input"
          onChange={(event) => {
            void selectFile(event.target.files?.[0])
            event.target.value = ''
          }}
        />
        <button
          type="button"
          disabled={busy || unavailable}
          onClick={() => inputRef.current?.click()}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            void selectFile(event.dataTransfer.files?.[0])
          }}
          className={`flex w-full items-center justify-center rounded-xl border-2 border-dashed px-4 py-6 text-center transition ${
            dragging ? 'border-accent bg-accent/5' : 'border-line hover:border-fg/40'
          }`}
        >
          {photo ? (
            <span className="flex items-center gap-4 text-left">
              <img src={photo.previewUrl} alt="" className="size-20 rounded-lg object-cover" />
              <span className="space-y-1">
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                  {uploading ? <Spinner /> : <CircleCheck className="size-4 text-emerald-600" />}
                  {uploading ? g.uploading : g.uploaded}
                </span>
                <span className="block text-xs text-muted underline">{g.change}</span>
              </span>
            </span>
          ) : (
            <span className="flex flex-col items-center gap-2.5">
              <span className="grid size-11 place-items-center rounded-full bg-ink text-ink-fg">
                <Upload className="size-5" />
              </span>
              <span className="text-sm font-semibold">{g.dropTitle}</span>
              <span className="text-xs text-muted">{g.dropHint}</span>
            </span>
          )}
        </button>
        <p className="text-xs leading-5 text-muted">{g.guidance}</p>
        {phoneOpen ? <PhoneUploadPanel paused={busy || unavailable} onPhoto={file => { if (isCurrent()) void selectFile(file) }} onClose={() => setPhoneOpen(false)} /> : (
          <button type="button" disabled={busy} onClick={() => setPhoneOpen(true)} className="btn-ghost hidden px-3 py-1.5 text-xs md:inline-flex" data-testid="phone-upload-open">
            <Smartphone className="size-4" /> {g.phoneOpen}
          </button>
        )}
      </section>

      {/* 2. 风格：只有一种风格时不显示 */}
      {STYLES.length > 1 ? (
        <section className="space-y-3">
          <StepTitle n={2}>{g.stepStyle}</StepTitle>
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={g.stepStyle}>
            {STYLES.map((style) => {
              const active = style.id === styleId
              const copy = c.styles[style.id as keyof typeof c.styles]
              const thumb = style.examples.aiVersions[0]
              return (
                <button
                  key={style.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy || unavailable}
                  data-testid={`style-${style.id}`}
                  onClick={() => selectStyle(style.id)}
                  className={`flex items-center gap-3 rounded-xl p-2 text-left transition ${active ? 'bg-card shadow-sm ring-2 ring-ink' : 'bg-bg-soft text-muted ring-1 ring-line hover:text-fg'}`}
                >
                  {thumb ? <img src={thumb.poster} alt="" loading="lazy" className="aspect-[3/4] w-10 shrink-0 rounded-md object-cover" /> : null}
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-fg">{copy.name}</span>
                    <span className="block text-xs text-muted">{copy.tagline}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      ) : null}

      {/* 时长 */}
      <section className="space-y-3">
        <StepTitle n={STYLES.length > 1 ? 3 : 2}>{g.stepLength}</StepTitle>
        <div className="grid grid-cols-3 gap-1 rounded-xl bg-bg-soft p-1" role="radiogroup" aria-label={g.stepLength}>
          {site.durations.map((d) => {
            const active = d.id === durationId
            return (
              <button
                key={d.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy || unavailable}
                data-testid={`duration-${d.id}`}
                onClick={() => setDurationId(d.id)}
                className={`rounded-lg px-2 py-2 text-center transition ${active ? 'bg-card shadow-sm ring-1 ring-line' : 'text-muted hover:text-fg'}`}
              >
                <span className="block text-sm font-semibold">
                  {g.seconds(d.seconds)}
                  {'isFull' in d && d.isFull ? ` · ${g.full}` : ''}
                </span>
                <span className="block text-xs text-muted">{g.creditsLabel(d.credits)}</span>
              </button>
            )
          })}
        </div>
      </section>

      <label className="flex items-start gap-3 text-xs leading-5 text-muted">
        <input
          type="checkbox"
          checked={consent}
          onChange={(event) => setConsent(event.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-[var(--ink)]"
          data-testid="consent"
        />
        <span>{g.consent}</span>
      </label>

      {/* CTA */}
      <div className="space-y-2">
        {loading ? (
          <div className="btn-primary w-full py-3.5 opacity-60">
            <Spinner />
          </div>
        ) : !user ? (
          <>
            <SignInLink config={config} redirect={pathname} signInPath={lp('/sign-in')} className="btn-primary w-full py-3.5" data-testid="generator-sign-up">
              <GoogleIcon /> {g.ctaSignUp}
            </SignInLink>
            {entryPack ? <p className="text-center text-xs text-muted">{g.guestPrice(duration.credits, formatPrice(entryPack.priceCents, entryPack.currency))}</p> : null}
            {photo ? <p className="text-center text-xs text-muted">{g.draftKept}</p> : null}
          </>
        ) : shortfall > 0 && coverPack ? (
          <>
            <button
              type="button"
              className="btn-primary w-full py-3.5"
              disabled={checkout.pending !== null || checkout.paused || checkout.unavailable}
              onClick={() => checkout.buy(coverPack.id)}
              data-testid="generator-buy"
            >
              {checkout.paused ? (
                c.pricing.paused
              ) : checkout.pending === coverPack.id ? (
                <>
                  <Spinner /> {c.pricing.buying}
                </>
              ) : (
                g.ctaBuyPack(coverPack.credits, formatPrice(coverPack.priceCents, coverPack.currency))
              )}
            </button>
            <p className="text-center text-xs">
              <LocalLink to="/pricing" className="text-muted underline" data-testid="generator-see-packs">
                {g.seePacks}
              </LocalLink>
            </p>
            <ErrorText code={checkout.error} />
          </>
        ) : shortfall > 0 ? (
          <LocalLink to="/pricing" className="btn-primary w-full py-3.5" data-testid="generator-buy">
            {g.ctaBuy}
          </LocalLink>
        ) : (
          <button
            type="button"
            className="btn-primary w-full py-3.5"
            disabled={busy || unavailable || !photo || !consent}
            onClick={generate}
            data-testid="generate"
          >
            {submitting ? <Spinner /> : null}
            {g.ctaGenerate(duration.credits)}
          </button>
        )}
        {user ? (
          <p className="text-center text-xs text-muted" data-testid="generator-balance">
            {g.balance(user.credits)}
            {shortfall > 0 ? ` · ${g.needMore(shortfall)}` : ''}
          </p>
        ) : null}
        {user && photo && !consent && !generation ? <p className="text-center text-xs text-muted">{g.needConsent}</p> : null}
        <ErrorText code={error} />
      </div>

      {generation ? <GenerationResult generation={generation} onReset={reset} /> : null}
    </section>
  )
}

function StepTitle({ n, children }: { n: number; children: string }) {
  return (
    <h3 className="flex items-center gap-2 text-sm font-semibold">
      <span className="grid size-5 place-items-center rounded-full bg-ink text-[11px] text-ink-fg">{n}</span>
      {children}
    </h3>
  )
}

function GenerationResult({ generation, onReset }: { generation: Generation; onReset: () => void }) {
  const g = useContent().generator
  const locale = useLocale()
  return (
    <div className="space-y-3 rounded-xl border border-line bg-bg-soft p-4" data-testid="generation-status" data-status={generation.status}>
      {isActiveGeneration(generation) ? (
        <p className="flex items-start gap-2 text-sm">
          <Spinner className="mt-0.5 size-4 shrink-0" />
          {generation.status === 'queued' ? g.queued : g.processing}
        </p>
      ) : generation.status === 'succeeded' && generation.videoUrl ? (
        <>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <CircleCheck className="size-4 text-emerald-600" /> {g.succeeded}
          </p>
          <div className="relative mx-auto w-fit">
            <AiBadge />
            <video crossOrigin="use-credentials" src={publicApiHref(generation.videoUrl)} controls playsInline className="max-h-[420px] rounded-lg bg-black" data-testid="generation-video" />
          </div>
          <p className="text-xs text-muted" data-testid="ai-notice">
            {g.aiNotice}
            {generation.expiresAt ? ` ${g.expiresOn(formatDate(generation.expiresAt, locale))}` : null}
          </p>
          <div className="flex flex-wrap gap-2">
            <a href={`${publicApiHref(generation.videoUrl)}?download=1`} className="btn-primary px-4 py-2" download>
              <Download className="size-4" /> {g.download}
            </a>
            <LocalLink to="/dashboard" className="btn-ghost px-4 py-2">
              {g.viewAll}
            </LocalLink>
            <button type="button" className="btn-ghost px-4 py-2" onClick={onReset}>
              {g.makeAnother}
            </button>
          </div>
        </>
      ) : (
        <div className="space-y-2 text-sm">
          <p className="flex items-center gap-2 font-semibold text-red-600 dark:text-red-400">
            <CircleAlert className="size-4" /> {g.failed}
          </p>
          {generation.refunded ? <p className="text-muted">{g.refunded}</p> : null}
          <button type="button" className="btn-ghost px-4 py-2" onClick={onReset}>
            {g.makeAnother}
          </button>
        </div>
      )}
    </div>
  )
}
