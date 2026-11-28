import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadAdminData } from '#/components/admin'
import { ApiRequestError } from '#/lib/api'
import { createRemoteDataController } from '#/lib/remote-data'

// Vitest不加载Vite插件；显式提供与默认Workers构建一致的公开数据。
beforeEach(() => vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.test', apiUrl: 'https://site.test', relativeApi: true }))
afterEach(() => vi.unstubAllGlobals())

it.each([401, 403])('后台读取%s不能继续展示旧管理数据，原异常保留', async status => {
  let denied = false
  let failing = false
  vi.stubGlobal('fetch', async () => Response.json(failing ? { error: 'forbidden' } : { users: ['private-owner'] }, { status: failing ? status : 200 }))
  const remote = createRemoteDataController('admin:owner', () => loadAdminData('/api/admin/users', () => { denied = true }))
  await remote.refresh()
  expect(remote.getSnapshot().data).toEqual({ users: ['private-owner'] })
  failing = true
  let caught: unknown
  try { await remote.refresh() } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(ApiRequestError)
  expect(remote.getSnapshot().error).toBe(caught)
  expect(denied).toBe(true)
})

it('后台连接失败保留已确认数据和原错误，恢复后可原页重试', async () => {
  const original = new Error('connection lost')
  let state = 'old'
  const deny = vi.fn()
  vi.stubGlobal('fetch', async () => {
    if (state === 'broken') throw original
    return Response.json({ users: [state] })
  })
  const remote = createRemoteDataController('admin:owner', () => loadAdminData('/api/admin/users', deny))
  await remote.refresh()
  state = 'broken'
  await expect(remote.refresh()).rejects.toBe(original)
  expect(remote.getSnapshot()).toMatchObject({ data: { users: ['old'] }, stale: true, error: original })
  expect(deny).not.toHaveBeenCalled()
  state = 'new'
  await remote.refresh()
  expect(remote.getSnapshot()).toMatchObject({ data: { users: ['new'] }, stale: false, error: null })
})

it('首次后台503是故障而非空列表，协议错误也不冒充权限变化', async () => {
  const deny = vi.fn()
  vi.stubGlobal('fetch', async () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 }))
  const remote = createRemoteDataController('admin:owner', () => loadAdminData('/api/admin/users', deny))
  await expect(remote.refresh()).rejects.toMatchObject({ status: 503 })
  expect(remote.getSnapshot()).toMatchObject({ status: 'error', data: undefined, stale: false })
  vi.stubGlobal('fetch', async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } }))
  await expect(remote.refresh()).rejects.toMatchObject({ code: 'invalid_response' })
  expect(deny).not.toHaveBeenCalled()
})
