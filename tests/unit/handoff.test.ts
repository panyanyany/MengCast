import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHandoffRoutes, sweepHandoff } from '#/server/handoff'
import { createHandoffStore } from '#/server/platform/database/handoff-store'
import { createD1Database } from '#/server/platform/database/d1'
import type { HttpAppContext } from '#/server/http-context'
import { d1Shim, migrate } from './d1-sqlite'

describe('手机传图原子状态与对象责任', () => {
  let sqlite: DatabaseSync
  const photos = new Map<string,Uint8Array>()
  beforeEach(() => { sqlite = new DatabaseSync(':memory:'); migrate(sqlite); photos.clear() })
  afterEach(() => sqlite.close())
  /** 使用真实SQLite条件更新，内存对象仅替代外部存储。 */
  function setup() {
    const store = createHandoffStore(createD1Database(d1Shim(sqlite) as unknown as D1Database), 'd1')
    const objects = {
      async put(key: string, body: ReadableStream<Uint8Array>) { photos.set(key,new Uint8Array(await new Response(body).arrayBuffer())) },
      async get(key: string) { const bytes = photos.get(key); return bytes ? { body: new Blob([new Uint8Array(bytes)]).stream(),size: bytes.length,contentType: 'image/png' } : null },
      async delete(key: string) { photos.delete(key) },
    }
    const app = createHandoffRoutes<HttpAppContext>({ store,objects,limit: async () => {} })
    return { store,objects,app }
  }
  it('并发上传/消费各有唯一赢家，不能重复领取', async () => {
    const { store } = setup(), expiry = new Date(Date.now()+60000).toISOString(), now = new Date().toISOString()
    await store.create('id',expiry)
    expect(await Promise.all([store.transition('id','pending','uploading',now),store.transition('id','pending','uploading',now)])).toEqual([true,false])
    expect(await store.transition('id','uploading','ready',now)).toBe(true)
    expect(await Promise.all([store.transition('id','ready','consumed',now),store.transition('id','ready','consumed',now)])).toEqual([true,false])
  })
  it('过期状态无法上传或消费，清理先删除对象再删除责任行', async () => {
    const deps = setup(), old = new Date(Date.now()-3600000).toISOString()
    await deps.store.create('expired',old)
    photos.set('handoff/expired/photo',new Uint8Array([1]))
    expect(await deps.store.transition('expired','pending','uploading',new Date().toISOString())).toBe(false)
    expect(await sweepHandoff(deps)).toBe(1)
    expect(photos.size).toBe(0)
    expect(await deps.store.read('expired')).toBeNull()
  })
  it('真实HTTP上传后只有一次领取，领取后删除对象', async () => {
    const { app } = setup()
    const created = await app.request('/api/handoff',{ method: 'POST' })
    const { token } = await created.json() as { token: string }
    const form = new FormData()
    form.set('token',token)
    form.set('file',new File([new Uint8Array([137,80,78,71,13,10,26,10])],'photo.png',{ type: 'image/png' }))
    const upload = new Request('http://localhost/api/handoff/photo',{ method: 'POST',body: form })
    upload.headers.set('content-length',String((await upload.clone().arrayBuffer()).byteLength))
    expect((await app.fetch(upload)).status).toBe(201)
    const take = () => app.request('/api/handoff/take',{ method: 'POST',headers: { 'content-type': 'application/json' },body: JSON.stringify({ token }) })
    // Hono默认错误响应只用于本测试容器；原子资格由真实数据库条件更新证明。
    app.onError((error,c) => c.json({ error: error.message },'status' in error ? error.status as 410 : 500))
    const results = await Promise.all([take(),take()])
    expect(results.map(r => r.status).sort()).toEqual([200,410])
    expect(photos.size).toBe(0)
  })
  it('对象删除故障保留责任行，下轮恢复后才删除状态', async () => {
    const deps = setup()
    await deps.store.create('old','2020')
    const failure = new Error('storage offline')
    await expect(sweepHandoff({ ...deps,objects: { delete: async () => { throw failure } } })).rejects.toMatchObject({ errors: [failure] })
    expect(await deps.store.read('old')).not.toBeNull()
    await sweepHandoff(deps)
    expect(await deps.store.read('old')).toBeNull()
  })
  it('首条删除失败不阻断后条；聚合异常保留原对象', async () => {
    const deps = setup(), failure = new Error('bad object')
    await deps.store.create('a', '2020')
    await deps.store.create('b', '2020')
    await expect(sweepHandoff({ ...deps, objects: { delete: async key => {
      if (key.includes('/a/')) throw failure
    } } })).rejects.toMatchObject({ errors: [failure] })
    expect(await deps.store.read('a')).not.toBeNull()
    expect(await deps.store.read('b')).toBeNull()
  })
  it('真实路由签发正文token，响应不缓存；token不会拼进路径', async () => {
    const { app } = setup()
    const response = await app.request('/api/handoff',{ method: 'POST' })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({ token: expect.stringMatching(/^[\w-]{43}$/),expiresInMs: 600000 })
  })
})
