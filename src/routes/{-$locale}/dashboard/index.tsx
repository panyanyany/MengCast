import { publicApiHref, publicWebsiteHref } from '#/lib/public-configuration'
import { createFileRoute } from '@tanstack/react-router'
import { Download, Share2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AiBadge, ErrorText, Spinner, StatusPill, formatDate } from '#/components/ui'
import { site } from '#/config/site'
import { api, errorCode, isActiveGeneration, type Generation } from '#/lib/api'
import { useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { captureSharePoster } from '#/lib/share-poster'
import { useSession } from '#/lib/session'
import { useRemoteData } from '#/lib/remote-data'

export const Route = createFileRoute('/{-$locale}/dashboard/')({
  component: VideosPage,
})

const TONES = { queued: 'muted', processing: 'warn', succeeded: 'ok', failed: 'bad', expired: 'muted', removed: 'bad' } as const

function VideosPage() {
  const { user, identityEpoch } = useSession()
  const identity = JSON.stringify([user?.id ?? null, identityEpoch])
  const current = useRef(identity)
  current.current = identity
  const isCurrent = useCallback(() => current.current === identity, [identity])
  // 同次渲染清除卡片、截帧状态及复制提示，旧账号不能短暂显示到新账号。
  return <IdentityVideos key={identity} isCurrent={isCurrent} />
}

function IdentityVideos({ isCurrent }: { isCurrent: () => boolean }) {
  const c = useContent()
  const d = c.dashboard
  const locale = useLocale()
  const lp = useLocalePath()
  const session = useSession()
  const remote = useRemoteData('videos', async () =>
    (await api<{ generations: Generation[] }>('/api/generations')).generations)
  const items = remote.data
  const [error, setError] = useState<string | null>(null)
  const [sharing, setSharing] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const blocked = session.loading || session.stale || session.refreshing || remote.stale || remote.refreshing || remote.status === 'error'
  const availability = useRef(blocked)
  availability.current = blocked
  const canChange = () => isCurrent() && !availability.current

  // 进行中任务持续查询；某次读取失败保留原列表，等待显式重试恢复。
  const hasActive = items?.some(isActiveGeneration) ?? false
  useEffect(() => {
    if (!hasActive || !remote.enabled || remote.stale) return
    const timer = setInterval(() => {
      void remote.refresh().catch((failure) => console.error('video list refresh failed', failure))
    }, 5000)
    return () => clearInterval(timer)
  }, [hasActive, remote.enabled, remote.stale, remote.refresh])

  const previouslyActive = useRef(false)
  useEffect(() => {
    if (previouslyActive.current && !hasActive && items && isCurrent()) {
      void session.refresh().catch((failure) => console.error('video balance refresh failed', failure))
    }
    previouslyActive.current = hasActive
  }, [hasActive, items, session.refresh, isCurrent])

  async function remove(id: string) {
    if (!canChange() || sharing !== null || !confirm(d.confirmDelete)) return
    setSharing(id)
    setError(null)
    try {
      await api(`/api/generations/${id}`, { method: 'DELETE' })
      if (!isCurrent()) return
      await remote.refresh()
    } catch (err) {
      console.error('video action failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      if (isCurrent()) setSharing(null)
    }
  }

  // 分享：先在浏览器里截一帧做链接预览图（失败就不带，分享页用站点默认图），再生成公开链接
  async function share(g: Generation) {
    if (!canChange() || sharing !== null || !g.videoUrl || !confirm(d.confirmShare)) return
    setSharing(g.id)
    setError(null)
    try {
      const poster = await captureSharePoster(publicApiHref(g.videoUrl), c.common.aiGenerated)
      // 截帧可能跨越账号切换；必须在实际 POST 前重新核对身份及可用性。
      if (!canChange()) return
      await api<{ shareId: string }>(`/api/generations/${g.id}/share`, { method: 'POST', blob: poster ?? undefined })
      if (!isCurrent()) return
      await remote.refresh()
      if (isCurrent()) setError(null)
    } catch (err) {
      console.error('video action failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      if (isCurrent()) setSharing(null)
    }
  }

  async function unshare(g: Generation) {
    if (!canChange() || sharing !== null || !confirm(d.confirmStopSharing)) return
    setSharing(g.id)
    setError(null)
    try {
      await api(`/api/generations/${g.id}/share`, { method: 'DELETE' })
      if (!isCurrent()) return
      await remote.refresh()
      if (isCurrent()) setCopied(null)
    } catch (err) {
      console.error('video action failed', err)
      if (isCurrent()) setError(errorCode(err))
    } finally {
      if (isCurrent()) setSharing(null)
    }
  }

  async function copyLink(shareId: string, id: string) {
    if (!isCurrent()) return
    const url = new URL(publicWebsiteHref(lp(`/v/${shareId}`)), window.location.origin).href
    try {
      await navigator.clipboard.writeText(url)
      if (isCurrent()) setCopied(id)
    } catch {
      // 剪贴板不可用（非 https、权限被拒）时让用户手动复制
      if (isCurrent()) prompt(d.copyPrompt, url)
    }
  }

  const failed = remote.status === 'error' || remote.stale
  const failureNotice = failed ? (
    <div role="alert" data-testid="videos-failure" className="space-y-2 rounded-lg bg-bg-soft p-4 text-sm">
      <p>{remote.stale ? c.common.refreshFailed : c.common.loadFailed}</p>
      {remote.stale ? <p>{c.common.staleData}</p> : null}
      <p>{c.common.submitPaused}</p>
      <ErrorText code={errorCode(remote.error)} />
      <button type="button" className="underline" disabled={remote.refreshing || session.stale || session.refreshing}
        onClick={() => { void remote.refresh().catch((failure) => console.error('video retry failed', failure)) }}>
        {c.common.retry}
      </button>
    </div>
  ) : null
  if (!items) return failureNotice ?? <Spinner className="size-5" />
  if (!items.length) return <>{failureNotice}<p className="text-muted">{d.empty}</p></>

  return (
    <div className="space-y-4">
      {failureNotice}
      <ErrorText code={error} />
      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4" data-testid="video-list">
        {items.map((g) => (
          <div
            key={g.id}
            className="card overflow-hidden"
            data-testid="video-item"
            data-status={g.status}
            data-media={g.removed ? 'removed' : g.expired ? 'expired' : g.videoUrl ? 'available' : 'none'}
          >
            <div className="relative grid aspect-[9/16] place-items-center bg-bg-soft">
              {g.status === 'succeeded' && g.videoUrl ? (
                <>
                  <AiBadge />
                  <video crossOrigin="use-credentials" src={publicApiHref(g.videoUrl)} controls playsInline preload="metadata" className="size-full bg-black object-contain" />
                </>
              ) : isActiveGeneration(g) ? (
                <Spinner className="size-6 text-muted" />
              ) : g.removed || g.expired ? (
                <span className="px-4 text-center text-sm text-muted">{g.removed ? d.removed : d.expired}</span>
              ) : (
                <span className="px-4 text-center text-sm text-muted">{g.refunded ? d.refundedNote : d.status.failed}</span>
              )}
            </div>
            <div className="space-y-2 p-4">
              <div className="flex items-center justify-between gap-2">
                {(() => {
                  // 成片被下架或过期后，任务状态仍是 succeeded，标签按媒体状态显示
                  const shown = g.removed ? 'removed' : g.expired ? 'expired' : g.status
                  return <StatusPill tone={TONES[shown]}>{d.status[shown] ?? shown}</StatusPill>
                })()}
                <span className="text-xs text-muted">
                  {d.seconds(g.durationSeconds)} · {c.nav.credits(g.creditsCost)}
                </span>
              </div>
              <p className="text-xs text-muted">{formatDate(g.createdAt, locale)}</p>
              {g.expiresAt ? <p className="text-xs text-muted">{d.expiresOn(formatDate(g.expiresAt, locale))}</p> : null}
              {g.status === 'failed' && g.refunded ? <p className="text-xs text-emerald-700 dark:text-emerald-400">{d.refundedNote}</p> : null}
              {!isActiveGeneration(g) ? (
                <div className="flex flex-wrap gap-2 pt-1">
                  {g.videoUrl ? (
                    <a href={`${publicApiHref(g.videoUrl)}?download=1`} className="btn-ghost px-3 py-1.5 text-xs" download>
                      <Download className="size-3.5" /> {d.download}
                    </a>
                  ) : null}
                  {g.videoUrl && site.share.enabled && !g.shareId ? (
                    <button
                      type="button"
                      className="btn-ghost px-3 py-1.5 text-xs"
                      onClick={() => share(g)}
                      disabled={blocked || sharing !== null}
                      data-testid="share-button"
                    >
                      {sharing === g.id ? <Spinner className="size-3.5" /> : <Share2 className="size-3.5" />} {d.share}
                    </button>
                  ) : null}
                  <button type="button" className="btn-ghost px-3 py-1.5 text-xs" onClick={() => remove(g.id)} disabled={blocked || sharing !== null}>
                    <Trash2 className="size-3.5" /> {d.delete}
                  </button>
                </div>
              ) : null}
              {g.videoUrl && g.shareId ? (
                <div className="space-y-1.5 rounded-lg bg-bg-soft p-2.5 text-xs" data-testid="share-controls">
                  <p className="text-muted">{d.sharedNote}</p>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    <a href={publicWebsiteHref(lp(`/v/${g.shareId}`))} target="_blank" rel="noopener" className="underline underline-offset-2" data-testid="share-link">
                      {d.openSharePage}
                    </a>
                    <button type="button" className="underline underline-offset-2" onClick={() => copyLink(g.shareId!, g.id)}>
                      {copied === g.id ? d.linkCopied : d.copyLink}
                    </button>
                    <button type="button" className="underline underline-offset-2" onClick={() => unshare(g)} disabled={blocked || sharing !== null} data-testid="stop-sharing">
                      {d.stopSharing}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
