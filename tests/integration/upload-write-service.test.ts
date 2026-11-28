import { createUpload as workersCreateUpload } from '../../src/server/platform/workers-uploads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUpload, type UploadDependencies } from '../../src/server/uploads'
import { createD1UploadWriteStore } from '../../src/server/platform/database/d1-upload-write-store'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { sha256Hex } from '../../src/server/util'
import { site } from '../../src/config/site'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const png = new Uint8Array([137,80,78,71,13,10,26,10])
afterEach(() => vi.restoreAllMocks())
/** 使用真实multipart和文件，声明MIME不代替魔数；不依赖HTTP宿主或假Env。 */
function request(bytes = png,options: { length?: string|null; mock?: string|Blob; file?: boolean } = {}) {
  const form = new FormData(); if (options.file !== false) form.append('file',new File([bytes],'image.txt',{ type: 'text/plain' }))
  if (options.mock !== undefined) form.append('mockOutcome',options.mock)
  const headers = new Headers()
  if (options.length !== null) headers.set('content-length',options.length ?? '512')
  return new Request('http://localhost/api/uploads',{ method: 'POST',headers,body: form })
}
/** 原生双库，受控对象实际保存字节/类型；不冒称真实R2/S3联调。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  const native = h.d1 ? createD1UploadWriteStore(h.d1) : createPostgresUploadWriteStore(h.pool!)
  const events: string[] = [], objects = new Map<string,{ bytes: Uint8Array;contentType: string }>()
  let original: unknown, stack: string | undefined
  const store = new Proxy(native,{ get(target,key) { const value = Reflect.get(target,key)
    return typeof value === 'function' ? async (...args: unknown[]) => { events.push(String(key)); try { return await value.apply(target,args) } catch (error) { original = error; stack = error instanceof Error ? error.stack : undefined; throw error } } : value
  } })
  const checkImage = vi.fn<UploadDependencies['checkImage']>(async () => { events.push('moderation'); return { allowed: true } })
  const put = vi.fn(async (key: string,bytes: Uint8Array,contentType: string) => {
    events.push('put'); expect(await h.database.first(`SELECT write_state FROM uploads WHERE r2_key=${h.d1 ? '?' : '$1'}`,[key])).toEqual({ write_state: 'pending' })
    objects.set(key,{ bytes,contentType })
  })
  const remove = vi.fn(async (key: string) => { events.push('delete'); objects.delete(key) })
  const limit = vi.fn(async (userId: string) => { events.push(`limit:${userId}`) })
  const deps: UploadDependencies = { store,checkImage,objects: { put,delete: remove },limit }
  return { ...h,deps,events,objects,put,remove,checkImage,limit,error: () => ({ original,stack }),rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM uploads ORDER BY id') }
}
async function apiFailure(promise: Promise<unknown>,status: number,code: string) { await expect(promise).rejects.toMatchObject({ status,code }) }
for (const backend of ['d1','postgres'] as const) describe(`${backend}上传业务持久资格`, () => {
  it('审核→pending预约→真实对象写入→ready激活，保原三字段/随机key/哈希和时间', async () => {
    const h = await setup(backend)
    try {
      const result = await createUpload(h.deps,request(png,{ mock: 'reject' }),'owner'), key = `uploads/owner/${result.id}`
      expect(result).toEqual({ id: expect.stringMatching(/^upl_/),contentType: 'image/png',size: 8 })
      expect(h.events).toEqual(['limit:owner','isBlocked','moderation','reserve','put','activate'])
      expect(await h.rows()).toEqual([{ id: result.id,user_id: 'owner',r2_key: key,content_type: 'image/png',size_bytes: 8,sha256: await sha256Hex(png),created_at: expect.any(String),expired_at: null,write_state: 'ready' }])
      expect(h.objects.get(key)).toEqual({ bytes: png,contentType: 'image/png' }); expect(h.remove).not.toHaveBeenCalled()
      expect(h.checkImage).toHaveBeenCalledWith({ bytes: png,contentType: 'image/png',mockOutcome: 'reject' })
    } finally { await h.close() }
  })
  it('Content-Length缺失/非法411及过大413在读取表单前拒绝，限流原错先于全部校验', async () => {
    const h = await setup(backend)
    try {
      for (const length of [null,'-1','abc','1.2']) await apiFailure(createUpload(h.deps,request(png,{ length }),'owner'),411,'length_required')
      await apiFailure(createUpload(h.deps,request(png,{ length: String(site.upload.maxBytes+65537) }),'owner'),413,'file_too_large')
      const error = new Error('limiter down'); h.limit.mockRejectedValueOnce(error)
      await expect(createUpload(h.deps,request(png,{ length: null }),'owner')).rejects.toBe(error)
      expect(h.events.every(event => event === 'limit:owner')).toBe(true); expect(await h.rows()).toEqual([]); expect(h.objects.size).toBe(0)
    } finally { await h.close() }
  })
  it('原formData失败/missing、文件大小和魔数拒绝，真实JPEG/WEBP按魔数类型保存', async () => {
    const h = await setup(backend)
    try {
      await apiFailure(createUpload(h.deps,new Request('http://localhost',{ method: 'POST',headers: { 'content-length': '1','content-type': 'application/json' },body: '{}' }),'owner'),400,'missing_file')
      await apiFailure(createUpload(h.deps,request(png,{ file: false }),'owner'),400,'missing_file')
      await apiFailure(createUpload(h.deps,request(new Uint8Array(site.upload.maxBytes+1)),'owner'),413,'file_too_large')
      await apiFailure(createUpload(h.deps,request(new TextEncoder().encode('<svg/>')),'owner'),415,'unsupported_file_type')
      expect(await h.rows()).toEqual([]); expect(h.checkImage).not.toHaveBeenCalled(); expect(h.put).not.toHaveBeenCalled()
      const jpeg = await createUpload(h.deps,request(new Uint8Array([255,216,255]),{ mock: new Blob(['ignored']) }),'owner')
      const webp = await createUpload(h.deps,request(new TextEncoder().encode('RIFF0000WEBP')),'owner')
      expect([jpeg.contentType,webp.contentType]).toEqual(['image/jpeg','image/webp']); expect(h.checkImage.mock.calls[0]?.[0].mockOutcome).toBeNull()
    } finally { await h.close() }
  })
  it('hash预检/审核拒绝与审核原错均不预约不PUT，审核后新增阻断由reserve复核', async () => {
    const h = await setup(backend); vi.spyOn(console,'warn').mockImplementation(() => {})
    try {
      await h.database.execute(`INSERT INTO blocked_media(sha256,created_at) VALUES (${h.d1 ? '?' : '$1'},'2026')`,[await sha256Hex(png)])
      await apiFailure(createUpload(h.deps,request(),'owner'),422,'content_rejected'); expect(h.checkImage).not.toHaveBeenCalled()
      await h.database.execute('DELETE FROM blocked_media'); h.checkImage.mockResolvedValueOnce({ allowed: false,reason: 'policy' })
      await apiFailure(createUpload(h.deps,request(),'owner'),422,'content_rejected')
      const error = new Error('moderation down'); h.checkImage.mockRejectedValueOnce(error); await expect(createUpload(h.deps,request(),'owner')).rejects.toBe(error)
      h.checkImage.mockImplementationOnce(async () => { await h.database.execute(`INSERT INTO blocked_media(sha256,created_at) VALUES (${h.d1 ? '?' : '$1'},'2026')`,[await sha256Hex(png)]); return { allowed: true } })
      await apiFailure(createUpload(h.deps,request(),'owner'),422,'content_rejected'); expect(await h.rows()).toEqual([]); expect(h.put).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('审核后账户禁用拒绝reserve，真实预检/预约数据库原错不吞且无对象副作用', async () => {
    const h = await setup(backend)
    try {
      h.checkImage.mockImplementationOnce(async () => { await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'"); return { allowed: true } })
      await apiFailure(createUpload(h.deps,request(),'owner'),403,'account_disabled')
      await h.database.execute("UPDATE users SET status='active' WHERE id='owner'")
      await h.database.execute('ALTER TABLE uploads ADD COLUMN guard INTEGER CONSTRAINT reserve_guard CHECK(guard IS NOT NULL)')
      const error: unknown = await createUpload(h.deps,request(),'owner').catch(error => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(h.error().original); expect((error as Error).stack).toBe(h.error().stack)
      expect(await h.rows()).toEqual([]); expect(h.put).not.toHaveBeenCalled(); expect(h.remove).not.toHaveBeenCalled()
      await h.database.execute('ALTER TABLE blocked_media RENAME TO unavailable_blocked')
      const missing: unknown = await createUpload(h.deps,request(),'owner').catch(error => error); expect(missing).toBe(h.error().original); expect(missing).toBeInstanceOf(Error)
    } finally { await h.close() }
  })
  for (const reason of ['account','blocked','expired'] as const) it(`PUT后${reason}拒绝激活，补删对象并保留pending元数据，无短期过期政策`, async () => {
    const h = await setup(backend)
    try {
      h.put.mockImplementationOnce(async (key,bytes,contentType) => { h.objects.set(key,{ bytes,contentType });
        if (reason === 'account') await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
        else if (reason === 'blocked') await h.database.execute(`INSERT INTO blocked_media(sha256,created_at) VALUES (${h.d1 ? '?' : '$1'},'2026')`,[await sha256Hex(png)])
        else await h.database.execute("UPDATE uploads SET expired_at='removed' WHERE user_id='owner'")
      })
      await apiFailure(createUpload(h.deps,request(),'owner'),reason === 'account' ? 403 : reason === 'blocked' ? 422 : 400,reason === 'account' ? 'account_disabled' : reason === 'blocked' ? 'content_rejected' : 'invalid_upload')
      expect(await h.rows()).toHaveLength(1); expect((await h.rows())[0]).toMatchObject({ write_state: 'pending',expired_at: reason === 'expired' ? 'removed' : null }); expect(h.objects.size).toBe(0); expect(h.remove).toHaveBeenCalledOnce()
    } finally { await h.close() }
  })
  for (const stage of ['put','activate'] as const) for (const cleanupFails of [false,true]) it(`${stage}原错保留，补删${cleanupFails ? '失败' : '成功'}不覆盖主因且pending保留`, async () => {
    const h = await setup(backend), log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      const primary = new Error('object put failed'), cleanup = new Error('delete failed')
      if (stage === 'put') h.put.mockImplementationOnce(async (key,bytes,contentType) => { h.objects.set(key,{ bytes,contentType }); throw primary })
      else if (h.d1) { await h.database.execute('CREATE TABLE activation_guard(ok INTEGER CONSTRAINT activation_check CHECK(ok=1))'); await h.database.execute('CREATE TRIGGER activation_reject AFTER UPDATE ON uploads BEGIN INSERT INTO activation_guard(ok) VALUES(0); END') }
      else await h.database.execute("ALTER TABLE uploads ADD CONSTRAINT activation_check CHECK(write_state<>'ready')")
      if (cleanupFails) h.remove.mockRejectedValueOnce(cleanup)
      const error: unknown = await createUpload(h.deps,request(),'owner').catch(error => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(stage === 'put' ? primary : h.error().original); expect((error as Error).stack).toBe(stage === 'put' ? primary.stack : h.error().stack)
      expect(await h.rows()).toHaveLength(1); expect((await h.rows())[0]).toMatchObject({ write_state: 'pending',expired_at: null }); expect(h.remove).toHaveBeenCalledOnce(); expect(h.objects.size).toBe(cleanupFails ? 1 : 0)
      if (cleanupFails) expect(log).toHaveBeenCalledWith('upload cleanup failed',expect.stringMatching(/^upl_/),cleanup)
    } finally { await h.close() }
  })
})
it('默认Workers真实D1/limiter/MEDIA及原mock生产政策；原HTTP尚不接线', async () => {
  const h = await setup('d1'); vi.spyOn(console,'warn').mockImplementation(() => {})
  try {
    const keys: string[] = [], media = { put: async (key: string,bytes: Uint8Array,options: { httpMetadata: { contentType: string } }) => { h.objects.set(key,{ bytes,contentType: options.httpMetadata.contentType }) },delete: async (key: string) => { h.objects.delete(key) } }
    const env = { DB: h.d1,MEDIA: media,APP_ENV: 'development',MODERATION_PROVIDER: 'mock',UPLOAD_LIMITER: { async limit({ key }: { key: string }) { keys.push(key); return { success: true } } } } as unknown as Env
    await apiFailure(workersCreateUpload(env,request(png,{ mock: 'reject' }),'owner'),422,'content_rejected'); expect(await h.rows()).toEqual([])
    const result = await workersCreateUpload(env,request(),'owner'); expect(result.contentType).toBe('image/png'); expect((await h.rows())[0]?.write_state).toBe('ready'); expect(keys).toEqual(['owner','owner'])
    await apiFailure(workersCreateUpload({ ...env,APP_ENV: 'production' },request(),'owner'),503,'moderation_not_configured'); expect(await h.rows()).toHaveLength(1)
  } finally { await h.close() }
})
