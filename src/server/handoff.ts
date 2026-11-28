import { Hono } from 'hono'
import { site } from '#/config/site'
import { ApiError, randomToken, sha256Hex } from './util'
import { sniffImageType } from './image-type'
import { readJson } from './http'
import { resolveHttpDependencies, type HttpDependencies } from './http-dependencies'
import type { HttpAppContext } from './http-context'
import type { StorageCapability } from './platform/contracts'

export const HANDOFF_TTL_MS = 10 * 60_000
export interface HandoffRow { id: string; state: string; expires_at: string }
/** 单条条件更新决定上传和领取赢家；不以对象读取/删除冒充原子消费。 */
export interface HandoffStore {
  create(id: string, expiresAt: string): Promise<void>
  read(id: string): Promise<HandoffRow | null>
  transition(id: string, from: string, to: string, now: string): Promise<boolean>
  expired(before: string): Promise<HandoffRow[]>
  remove(id: string): Promise<void>
}
export interface HandoffDependencies {
  store: HandoffStore
  objects: StorageCapability
  limit(request: Request): Promise<void>
}
/** token仅从正文读取，持久层只保存摘要，不进入URL查询串或日志。 */
async function identity(token: unknown) {
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new ApiError(410, 'handoff_expired')
  return sha256Hex(token)
}
const keyFor = (id: string) => `handoff/${id}/photo`

/** 过期照片先删对象再删状态，失败保留责任供下次恢复；每次有界处理。 */
export async function sweepHandoff(deps: { store: HandoffStore; objects: Pick<StorageCapability, 'delete'> }, now = Date.now()) {
  const rows = await deps.store.expired(new Date(now - 50 * 60_000).toISOString())
  const failures: unknown[] = []
  for (const row of rows) {
    try {
      await deps.objects.delete(keyFor(row.id))
      await deps.store.remove(row.id)
    } catch (error) { failures.push(error) }
  }
  // 反例：首条坏对象不能挡住整批；原异常随聚合错误交给宿主记录。
  if (failures.length) throw new AggregateError(failures, 'Handoff cleanup failed')
  return rows.length
}

/** 手机持有上传能力，桌面持有领取能力；收到照片后仍必须走正式上传审核。 */
export function createHandoffRoutes<E extends HttpAppContext>(provided: HttpDependencies<HandoffDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/api/handoff', async c => {
    const deps = resolveHttpDependencies(provided, c)
    await deps.limit(c.req.raw)
    const token = randomToken(), id = await identity(token)
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_MS).toISOString()
    await deps.store.create(id, expiresAt)
    c.header('Cache-Control', 'no-store')
    return c.json({ token, expiresAt, expiresInMs: HANDOFF_TTL_MS })
  })
  routes.post('/api/handoff/photo', async c => {
    const deps = resolveHttpDependencies(provided, c)
    await deps.limit(c.req.raw)
    const length = c.req.header('content-length')
    if (!length || !/^\d+$/.test(length)) throw new ApiError(411, 'length_required')
    if (Number(length) > site.upload.maxBytes + 64 * 1024) throw new ApiError(413, 'file_too_large')
    const form = await c.req.raw.formData(), id = await identity(form.get('token')), file = form.get('file')
    if (!file || typeof file === 'string') throw new ApiError(400, 'missing_file')
    if (file.size > site.upload.maxBytes) throw new ApiError(413, 'file_too_large')
    const bytes = new Uint8Array(await file.arrayBuffer()), type = sniffImageType(bytes)
    if (!type || !(site.upload.contentTypes as readonly string[]).includes(type)) throw new ApiError(415, 'unsupported_file_type')
    if (!await deps.store.transition(id, 'pending', 'uploading', new Date().toISOString())) {
      const row = await deps.store.read(id)
      throw new ApiError(row && Date.parse(row.expires_at) > Date.now() ? 409 : 410, row && Date.parse(row.expires_at) > Date.now() ? 'handoff_used' : 'handoff_expired')
    }
    // 上传失败不开放第二次竞争写；到期清理保留对象责任。
    await deps.objects.put(keyFor(id), new Blob([bytes]).stream(), type)
    if (!await deps.store.transition(id, 'uploading', 'ready', new Date().toISOString())) {
      await deps.objects.delete(keyFor(id))
      throw new ApiError(410, 'handoff_expired')
    }
    return c.json({ ok: true }, 201)
  })
  routes.post('/api/handoff/take', async c => {
    const deps = resolveHttpDependencies(provided, c), body = await readJson<{ token: string }>(c)
    const id = await identity(body.token), now = new Date().toISOString()
    c.header('Cache-Control', 'no-store')
    if (await deps.store.transition(id, 'ready', 'consumed', now)) {
      const object = await deps.objects.get(keyFor(id))
      if (!object) throw new Error('Claimed handoff photo is missing')
      // 读取故障不重开领取，避免同一照片并发投递；客户端重新建立二维码。
      const bytes = await new Response(object.body).arrayBuffer()
      await deps.objects.delete(keyFor(id))
      return c.body(bytes, 200, { 'Content-Type': object.contentType ?? 'application/octet-stream' })
    }
    const row = await deps.store.read(id)
    if (row && row.expires_at > now && ['pending', 'uploading'].includes(row.state)) return c.body(null, 204)
    throw new ApiError(410, 'handoff_expired')
  })
  return routes
}
