import { afterEach, describe, expect, it, vi } from 'vitest'
import { runProbe, PROBE_TARGETS, type ProbeDependencies, type ProbeOutcome } from '../../src/server/probes'
import { createWorkersProbeDependencies } from '../../src/server/platform/workers-probes'
import { getSettings } from '../../src/server/settings'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import type { UserRow } from '../../src/server/types'
import type { EmailConfig, Mailer } from '../../src/server/email'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const secret = 'fixture_key_1234567890'
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
/** 对象/缓存/外部协议为受控能力，支付覆盖读取使用真实双库设置服务。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId:'admin',orderId:'order',generationId:'job' }); await h.database.execute("UPDATE users SET role='admin' WHERE id='admin'")
  const admin = (await h.database.first<UserRow>("SELECT * FROM users WHERE id='admin'"))!
  const objects = new Map<string,string>(), values = new Map<string,string>(), operations: string[] = []
  const storage = { put:vi.fn(async (key:string,body:string) => { operations.push('put');objects.set(key,body) }),
    head:vi.fn(async (key:string) => { operations.push('head');return objects.has(key)?{ key,size:objects.get(key)!.length }:null }),
    delete:vi.fn(async (key:string) => { operations.push('delete');objects.delete(key) }) }
  const cache = { put:vi.fn(async (key:string,value:string,_ttl?:number) => { values.set(key,value) }),
    get:vi.fn(async (key:string) => values.get(key)??null), delete:vi.fn(async (key:string) => { values.delete(key) }) }
  const send = vi.fn(async (_message:Parameters<Mailer['send']>[0]) => ({ messageId:'fixture-message' }))
  const config:EmailConfig = { mailer:{ send },from:{ email:'from@example.com',name:'Fixture' },siteUrl:'https://fixture.example',provider:'resend' }
  const replies:Record<string,ProbeOutcome> = { payment:{ status:'ok',message:'payment protocol' },video:{ status:'warn',message:'video protocol' },moderation:{ status:'skipped',message:'moderation protocol' } }
  const transport = vi.fn(async (url:string) => Response.json(replies[new URL(url).pathname.slice(1)]))
  // 回调实际读取受控协议响应，结果不是常量成功，也不是生产服务商普通配置适配。
  const exchange = async (target:string,override=''):Promise<ProbeOutcome> => {
    const response = await transport(`https://provider.fixture/${target}?override=${encodeURIComponent(override)}`)
    if (!response.ok) throw new Error(`protocol HTTP ${response.status}`)
    return response.json() as Promise<ProbeOutcome>
  }
  const settings = h.d1?createD1SettingsStore(h.d1):createPostgresSettingsStore(h.pool!)
  const saves = h.d1?createD1SettingsSaveStore(h.d1):createPostgresSettingsSaveStore(h.pool!)
  let configured=true, original:unknown
  const paymentOverride = vi.fn(async () => { try { return (await getSettings({ store:settings,cache })).paymentProvider } catch(error) { original=error;throw error } })
  const deps:ProbeDependencies = { storage,cache,email:()=>configured?config:null,paymentOverride,
    providers:{ payment:override=>exchange('payment',override),video:()=>exchange('video'),moderation:()=>exchange('moderation') },
    labels:{ storage:'fixture-object',kv:'fixture-cache',email:'fixture-email',payment:'fixture-payment',video:'fixture-video',moderation:'fixture-moderation' },secrets:{ API_KEY:secret } }
  return { ...h,deps,admin,objects,values,operations,storage,cache,send,config,replies,transport,paymentOverride,
    configure:(value:boolean)=>{ configured=value },original:()=>original,
    save:(paymentProvider:string)=>saves.save({ adminId:'admin',patch:{ paymentProvider },now:'2026-10-27' }) }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}完整原生探测编排`,()=>{
  it('对象使用随机_probe key实际put/head/delete，缓存实际写读删TTL60，不残留探测记录',async()=>{
    const h=await setup(backend)
    try {
      const object=await runProbe(h.deps,'storage',h.admin)
      expect(object).toMatchObject({ target:'storage',provider:'fixture-object',status:'ok',message:'写入、读取、删除正常' });expect(object.ms).toBeGreaterThanOrEqual(0)
      expect(h.operations).toEqual(['put','head','delete']);expect(h.objects.size).toBe(0)
      expect(h.storage.put.mock.calls[0]).toEqual([expect.stringMatching(/^_probe\/prb_/),'probe'])
      expect(h.storage.head.mock.calls[0][0]).toBe(h.storage.delete.mock.calls[0][0])
      expect(await runProbe(h.deps,'kv',h.admin)).toMatchObject({ provider:'fixture-cache',status:'ok' })
      const key=h.cache.put.mock.calls[0][0];expect(key).toMatch(/^probe:prb_/);expect(h.cache.put).toHaveBeenCalledWith(key,'1',60)
      expect(h.cache.get).toHaveBeenCalledWith(key);expect(h.cache.delete).toHaveBeenCalledWith(key);expect(h.values.size).toBe(0)
      expect(h.paymentOverride).not.toHaveBeenCalled();expect(h.transport).not.toHaveBeenCalled()
    }finally{await h.close()}
  })
  for(const fault of ['put','head','delete'] as const)it(`对象${fault}故障仍诊断fail并清理临时对象`,async()=>{
    const h=await setup(backend)
    try {
      const failure=new Error('object failure '+secret)
      if(fault==='put')h.storage.put.mockImplementationOnce(async(key,body)=>{h.objects.set(key,body);throw failure})
      else h.storage[fault].mockRejectedValueOnce(failure)
      expect(await runProbe(h.deps,'storage',h.admin)).toMatchObject({ status:'fail',message:'object failure ***' })
      if(fault==='put')expect(h.storage.head).not.toHaveBeenCalled()
      expect(h.storage.delete).toHaveBeenCalledTimes(1)
      expect(h.objects.size).toBe(fault==='delete'?1:0)
    }finally{await h.close()}
  })
  it('对象head缺失仍删除；KV读不到值后仍删除并fail',async()=>{
    const h=await setup(backend)
    try {
      h.storage.head.mockResolvedValueOnce(null);expect(await runProbe(h.deps,'storage',h.admin)).toMatchObject({ status:'fail',message:'写入后读不到对象' });expect(h.objects.size).toBe(0)
      h.cache.get.mockResolvedValueOnce(null);expect(await runProbe(h.deps,'kv',h.admin)).toMatchObject({ status:'fail',message:'写入后读不到值' });expect(h.values.size).toBe(0)
    }finally{await h.close()}
  })
  for(const fault of ['put','get','delete'] as const)it(`缓存${fault}故障保fail与TTL并清理，不伪称清理成功`,async()=>{
    const h=await setup(backend)
    try {
      const failure=new Error('cache failure')
      if(fault==='put')h.cache.put.mockImplementationOnce(async(key,value)=>{h.values.set(key,value);throw failure})
      else h.cache[fault].mockRejectedValueOnce(failure)
      expect(await runProbe(h.deps,'kv',h.admin)).toMatchObject({ status:'fail',message:'cache failure' })
      if(fault==='put')expect(h.cache.get).not.toHaveBeenCalled()
      else expect(h.cache.put.mock.calls[0][2]).toBe(60)
      expect(h.cache.delete).toHaveBeenCalledTimes(1)
      expect(h.values.size).toBe(fault==='delete'?1:0)
    }finally{await h.close()}
  })
  it('邮件配置逐调用解析，skipped/真实Mailer发送/异常fail，管理员地址与渠道说明保持',async()=>{
    const h=await setup(backend)
    try {
      h.configure(false);expect(await runProbe(h.deps,'email',h.admin)).toMatchObject({ status:'skipped' });expect(h.send).not.toHaveBeenCalled()
      h.configure(true);expect(await runProbe(h.deps,'email',h.admin)).toMatchObject({ status:'ok',message:expect.stringContaining('Resend') })
      expect(h.send.mock.calls[0][0]).toMatchObject({ to:h.admin.email,from:h.config.from,replyTo:h.config.from.email })
      h.send.mockRejectedValueOnce(new Error(secret));expect(await runProbe(h.deps,'email',h.admin)).toMatchObject({ status:'fail',message:'***' })
    }finally{await h.close()}
  })
  it('实际双库覆盖控制付款provider/协议参数，六目标标签、状态、ms与脱敏截断',async()=>{
    const h=await setup(backend)
    try {
      await h.save('stripe');h.replies.payment={ status:'warn',message:'price warning' }
      vi.spyOn(Date,'now').mockReturnValueOnce(100).mockReturnValueOnce(137)
      expect(await runProbe(h.deps,'payment',h.admin)).toEqual({ target:'payment',provider:'stripe',status:'warn',message:'price warning',ms:37 })
      expect(h.transport.mock.calls[0][0]).toBe('https://provider.fixture/payment?override=stripe')
      expect(await runProbe(h.deps,'video',h.admin)).toMatchObject({ target:'video',provider:'fixture-video',status:'warn',message:'video protocol' })
      expect(await runProbe(h.deps,'moderation',h.admin)).toMatchObject({ target:'moderation',provider:'fixture-moderation',status:'skipped' })
      h.replies.video={ status:'fail',message:(secret+' '+secret+' ').repeat(100) }
      const redacted=await runProbe(h.deps,'video',h.admin);expect(redacted.status).toBe('fail');expect(redacted.message).not.toContain(secret);expect(redacted.message).toHaveLength(500)
      h.transport.mockRejectedValueOnce(new Error('provider '+secret));expect(await runProbe(h.deps,'video',h.admin)).toMatchObject({ status:'fail',message:'provider ***' })
    }finally{await h.close()}
  })
  it('支付设置真实DB错误在try外原对象/stack抛出，其它目标不读取设置',async()=>{
    const h=await setup(backend)
    try {
      await h.database.execute('ALTER TABLE settings_state RENAME TO unavailable_state')
      const error=await runProbe(h.deps,'payment',h.admin).catch((error:unknown)=>error)
      expect(error).toBeInstanceOf(Error);expect(error).toBe(h.original());expect((error as Error).stack).toBeTruthy();expect(h.transport).not.toHaveBeenCalled()
      expect(await runProbe(h.deps,'storage',h.admin)).toMatchObject({ status:'ok' });expect(h.paymentOverride).toHaveBeenCalledTimes(1)
    }finally{await h.close()}
  })
})
it('默认Workers六目标仍接真实现有协议能力，不调用原生受控provider回调',async()=>{
  const h=await setup('d1')
  try {
    const env={ DB:h.d1,MEDIA:h.storage,KV:{...h.cache,put:(key:string,value:string,options:{expirationTtl?:number})=>h.cache.put(key,value,options.expirationTtl)},
      EMAIL_FROM:h.config.from.email,EMAIL:h.config.mailer,SITE_URL:h.config.siteUrl,PAYMENT_PROVIDER:'mock',VIDEO_PROVIDER:'mock',MODERATION_PROVIDER:'none',APP_ENV:'development' } as unknown as Env
    const results=[];for(const target of PROBE_TARGETS)results.push(await runProbe(createWorkersProbeDependencies(env),target,h.admin))
    expect(results.map(r=>[r.target,r.status])).toEqual([['storage','ok'],['kv','ok'],['email','ok'],['payment','ok'],['video','ok'],['moderation','skipped']])
    expect(results.map(r=>r.provider)).toEqual(['R2','KV','Email','mock','mock','none']);expect(h.send).toHaveBeenCalledTimes(1);expect(h.transport).not.toHaveBeenCalled()
  }finally{await h.close()}
})
