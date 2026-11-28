import { useSession } from '#/lib/session'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { AdminPage, FilterSelect, LoadState, PAGE_SIZE, Pager, adminAction, shortDate, useAdminData } from '#/components/admin'

export const Route = createFileRoute('/admin/messages')({
  component: AdminMessages,
})

type MessageRow = { id: string; user_id: string | null; email: string; topic: string; message: string; status: 'open' | 'closed'; created_at: string }

const TOPICS: Record<string, string> = { general: '一般咨询', billing: '账单', bug: 'Bug', partnership: '合作' }

function AdminMessages() {
  const session = useSession()
  return <AdminMessagesBody key={JSON.stringify([session.user?.id, session.identityEpoch])} />
}

function AdminMessagesBody() {
  const session = useSession()
  const [status, setStatus] = useState<'open' | 'closed'>('open')
  const [page, setPage] = useState(1)
  const { data, error, loading, reload, stale, unavailable } = useAdminData<{ messages: MessageRow[] }>(`/api/admin/messages?status=${status}&page=${page}`)
  const rows = data?.messages ?? []

  const [busy, setBusy] = useState(false)
  const pending = useRef(false), mounted = useRef(true)
  const resource = `${status}:${page}`
  const allowed = !unavailable && session.status === 'authenticated' && session.user?.role === 'admin'
    && !session.stale && !session.refreshing
  const latest = useRef({ allowed, resource, reload })
  latest.current = { allowed, resource, reload }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  // 状态与审计在服务端原子提交；旧筛选/身份回包不刷新新资源。
  async function toggle(m: MessageRow) {
    if (!mounted.current || !latest.current.allowed || pending.current) return
    pending.current = true
    setBusy(true)
    const submittedResource = resource
    try {
      const ok = await adminAction(`/api/admin/messages/${m.id}/status`, { status: m.status === 'open' ? 'closed' : 'open' })
      if (ok && mounted.current && latest.current.allowed && latest.current.resource === submittedResource) await latest.current.reload()
    } catch (error) {
      console.error('admin message status change failed', error)
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <AdminPage title="用户留言" actions={<button className="btn-ghost" disabled={loading || busy} onClick={() => void reload()}>刷新</button>}>
      <FilterSelect
        label="状态"
        value={status}
        onChange={(v) => {
          setStatus(v as 'open' | 'closed')
          setPage(1)
        }}
        options={[
          ['open', '待处理'],
          ['closed', '已关闭'],
        ]}
      />
      <LoadState loading={loading && !data} error={error} retry={reload} stale={stale} empty={!!data && !rows.length} />
      <div className="space-y-3" data-testid="admin-messages">
        {rows.map((m) => (
          <div key={m.id} className="card space-y-2 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="flex items-center gap-2">
                <span className="chip">{TOPICS[m.topic] ?? m.topic}</span>
                <a href={`mailto:${m.email}`} className="font-medium hover:underline">
                  {m.email}
                </a>
                {m.user_id ? <span className="text-xs text-muted">已登录用户</span> : null}
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted">{shortDate(m.created_at)}</span>
                <button type="button" className="btn-ghost px-2.5 py-1 text-xs" disabled={busy || !allowed} onClick={() => void toggle(m)}>
                  {m.status === 'open' ? '标记已处理' : '重新打开'}
                </button>
              </div>
            </div>
            <p className="whitespace-pre-wrap text-sm leading-6">{m.message}</p>
          </div>
        ))}
      </div>
      <Pager page={page} onPage={setPage} hasMore={rows.length === PAGE_SIZE} />
    </AdminPage>
  )
}
