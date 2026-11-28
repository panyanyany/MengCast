import {afterEach,expect,it,vi} from 'vitest'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {runServerDoctor,serverDoctorOptions,serverEnvironmentIssues,serverHostIssues,safeDoctorMessage,serverHealthIssue,postgresDumpIssues} from '../../scripts/doctor-server'
import * as fs from 'node:fs'
import * as childProcess from 'node:child_process'
import {serverR2Issues,R2DoctorError} from '../../scripts/doctor-r2'
import {site,sellingPlans} from '../../src/config/site'

vi.mock('../../src/config/site', async importOriginal => {
 const original=await importOriginal<typeof import('../../src/config/site')>()
 return {...original,site:{...original.site,domain:'doctor-fixture.invalid'}}
})

// Node内建模块的真实ESM导出不可配置；复制导出以便局部模拟运行时探针。
vi.mock('node:fs', async importOriginal => ({...(await importOriginal<typeof import('node:fs')>())}))
vi.mock('node:child_process', async importOriginal => ({...(await importOriginal<typeof import('node:child_process')>())}))

vi.mock('../../scripts/doctor-r2', async importOriginal => ({
 ...(await importOriginal<typeof import('../../scripts/doctor-r2')>()),serverR2Issues:vi.fn(async()=>[])
}))

const directories:string[]=[]
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();for(const directory of directories.splice(0))rmSync(directory,{recursive:true,force:true})})
function environment():Record<string,string>{return {
 DEPLOY_TARGET:'vps',APP_ENV:'production',SITE_URL:`https://${site.domain}`,API_URL:`https://api.${site.domain}`,
 DATABASE_URL:'postgresql://user:SECRET_VALUE@127.0.0.1/db',REDIS_URL:'redis://:SECRET_VALUE@127.0.0.1',R2_ENDPOINT:'https://account.r2.cloudflarestorage.com',R2_BUCKET_NAME:'fixture-media',R2_ACCESS_KEY_ID:'access',R2_SECRET_ACCESS_KEY:'SECRET_VALUE',SESSION_SECRET:'s'.repeat(48),
 AUTH_PROVIDER:'google',GOOGLE_CLIENT_ID:'google-client',GOOGLE_CLIENT_SECRET:'SECRET_VALUE',PAYMENT_PROVIDER:'dodo',DODO_API_KEY:'SECRET_VALUE',DODO_WEBHOOK_SECRET:'SECRET_VALUE',DODO_ENVIRONMENT:'live',DODO_PRODUCTS:JSON.stringify(Object.fromEntries([...site.packages,...sellingPlans].map(item=>[item.id,'product-id']))),VIDEO_PROVIDER:'fal',FAL_KEY:'SECRET_VALUE',MODERATION_PROVIDER:'none',ADMIN_EMAILS:`ops@${site.domain}`,
}}
it('参数有明确缺省值，拒绝未知参数和缺值',()=>{
 expect(serverDoctorOptions([])).toEqual({envFile:'.env',apiHost:'.local/runtime/api.json',taskHost:'.local/runtime/task.json',online:false,r2WriteTest:false})
 expect(serverDoctorOptions(['--r2-write-test'])).toMatchObject({r2WriteTest:true,online:false})
 expect(serverDoctorOptions(['--env-file','custom.env','--online']).envFile).toBe('custom.env')
 for(const args of [['--bad'],['toString','x'],['constructor','x'],['--env-file'],['--task-host','--online']])expect(()=>serverDoctorOptions(args)).toThrow()
})
it('复用VPS规则聚合缺项，不要求CF绑定，并检查生产模式',()=>{
 const env=environment()
 expect(serverEnvironmentIssues(env).filter(issue=>issue.level==='error')).toEqual([])
 delete env.DATABASE_URL;delete env.FAL_KEY;env.APP_ENV='staging'
 const issues=serverEnvironmentIssues(env)
 expect(issues.map(issue=>issue.key)).toEqual(expect.arrayContaining(['DATABASE_URL','FAL_KEY','APP_ENV']))
 expect(issues.some(issue=>issue.key==='bindings')).toBe(false)
 expect(JSON.stringify(issues)).not.toContain('SECRET_VALUE')
})
it('规则中的URL和多行私钥值不回显到终端',()=>{
 const env=environment(),key='-----BEGIN PRIVATE KEY-----\nSECRET_VALUE\n-----END PRIVATE KEY-----'
 env.WAFFO_PRIVATE_KEY=key
 const message=safeDoctorMessage(`Bad ${env.DATABASE_URL}, ${key}`,env)
 expect(message).not.toContain('SECRET_VALUE');expect(message).not.toContain('PRIVATE KEY');expect(message).not.toContain('\n')
})
it('API与worker复用真实宿主解析器，队列命名空间不一致会报错',()=>{
 mkdirSync('.tmp',{recursive:true})
 const directory=mkdtempSync(resolve('.tmp/doctor-server-'));directories.push(directory)
 const service=resolve(directory,'pg_service.conf');writeFileSync(service,'[backup]\nhost=localhost\n',{mode:0o600})
 const dynamic=resolve(directory,'dynamic');mkdirSync(resolve(dynamic,'server'),{recursive:true});writeFileSync(resolve(dynamic,'server/dynamic-share-server.js'),'export {}')
 const runtime={project:'same-project',listen:{host:'127.0.0.1',port:3200},limits:Object.fromEntries(['auth','upload','generation','diagnostics'].map(key=>[key,{count:10,seconds:60}]))}
 const host={runtime,dump:{service:'backup',serviceFile:service,schema:'public'},dynamicDirectory:dynamic}
 const apiHost=resolve(directory,'api.json'),taskHost=resolve(directory,'task.json'),task={maintenanceIntervalMs:300000,failureScanIntervalMs:10000}
 writeFileSync(apiHost,JSON.stringify(host),{mode:0o600});writeFileSync(taskHost,JSON.stringify({...host,task}),{mode:0o600})
 const options={envFile:'unused',apiHost,taskHost,online:false}
 expect(serverHostIssues(environment(),options)).toEqual([])
 writeFileSync(taskHost,JSON.stringify({...host,runtime:{...runtime,project:'different'},task}))
 expect(serverHostIssues(environment(),options)).toContainEqual(expect.objectContaining({key:'runtime.project'}))
 writeFileSync(taskHost,'{"runtime":"SECRET_VALUE"}')
 const issues=serverHostIssues(environment(),options)
 expect(issues).toContainEqual(expect.objectContaining({key:'task.task'}));expect(JSON.stringify(issues)).not.toContain('SECRET_VALUE')
})
it('联网模式必须确认原生数据库和Redis就绪，不能把Workers或502当作通过',async()=>{
 const fetcher=vi.fn<typeof fetch>(async()=>Response.json({ok:true,dependencies:{database:'ready',redis:'ready'}}))
 expect(await serverHealthIssue('https://api.test.invalid',fetcher)).toBeUndefined()
 expect(String(fetcher.mock.calls[0][0])).toBe('https://api.test.invalid/api/health')
 for(const response of [Response.json({ok:true,dependencies:{database:'ready'}}),Response.json({ok:false,dependencies:{database:'ready',redis:'unavailable'}}),new Response('SECRET_VALUE',{status:502})]){
  fetcher.mockResolvedValueOnce(response)
  expect(await serverHealthIssue('https://api.test.invalid',fetcher)).toMatchObject({key:'api.health',level:'error'})
 }
 fetcher.mockRejectedValueOnce(new TypeError('SECRET_VALUE'))
 expect(JSON.stringify(await serverHealthIssue('https://api.test.invalid',fetcher))).not.toContain('SECRET_VALUE')
 fetcher.mockClear()
 expect(await serverHealthIssue('https://user:SECRET_VALUE@api.test.invalid',fetcher)).toMatchObject({key:'api.health'})
 expect(fetcher).not.toHaveBeenCalled()
})

it('短值普通环境变量不会破坏修复命令，短密钥仍会隐藏',()=>{
 expect(safeDoctorMessage('chmod 600; Node 24; pnpm install',{FLAG:'0',SHLVL:'1',ENABLED:'true'})).toBe('chmod 600; Node 24; pnpm install')
 expect(safeDoctorMessage('secret=x',{API_KEY:'x'})).toBe('secret=[已隐藏]')
})

/** 从真实命令入口验证输出和退出码，输入及产物全部留在临时目录。 */
it('CLI缺环境文件仍汇总独立检查，非法参数返回失败',()=>{
 mkdirSync('.tmp',{recursive:true})
 const directory=mkdtempSync(resolve('.tmp/doctor-server-'));directories.push(directory)
 const script=resolve('scripts/doctor-server.ts')
 const childEnvironment={...process.env,SHLVL:'1',FLAG:'0'}
 for(const key of Object.keys(childEnvironment))if(!['PATH','SHLVL','FLAG'].includes(key))Reflect.deleteProperty(childEnvironment,key)
 const invoke=(args:string[])=>spawnSync(process.execPath,['--import',import.meta.resolve('tsx'),script,...args],{
  cwd:directory,encoding:'utf8',timeout:20000,env:childEnvironment,
 })
 const missing=invoke([])
 expect(missing.status).toBe(1)
 expect(missing.stdout).toContain('envFile')
 expect(missing.stdout).toContain('ENOENT')
 expect(missing.stdout).toContain('build.frontend')
 expect(missing.stdout).toContain('未执行')
 const bad=invoke(['toString','SECRET_VALUE'])
 expect(bad.status).toBe(1);expect(bad.stderr).toContain('参数无效')
 expect(bad.stderr).not.toContain('SECRET_VALUE')
 const envFile=resolve(directory,'test.env')
 writeFileSync(envFile,'APP_ENV=production\nSESSION_SECRET=SECRET_VALUE\nFLAG=0\n',{mode:0o644})
 const incomplete=invoke(['--env-file',envFile])
 expect(incomplete.status).toBe(1)
 expect(incomplete.stdout).toContain('DATABASE_URL')
 expect(incomplete.stdout).toContain('chmod 600')
 expect(incomplete.stdout+incomplete.stderr).not.toContain('SECRET_VALUE')
},30000)

// 错误示范：只检查PATH中的pg_dump，不能证明实际备份使用的PG16工具可执行。
it('检查固定备份工具路径与版本，不接受PATH中的替代工具',()=>{
 const run=vi.fn<NonNullable<Parameters<typeof postgresDumpIssues>[0]>>()
 run.mockReturnValue({status:0,stdout:'pg_dump (PostgreSQL) 16.6',stderr:'',pid:1,output:[],signal:null})
 expect(postgresDumpIssues(run)).toEqual([])
 expect(run.mock.calls[0][0]).toBe('/usr/lib/postgresql/16/bin/pg_dump')
 run.mockReturnValue({...run.mock.results[0].value,status:1})
 expect(postgresDumpIssues(run)[0].key).toBe('pg_dump')
 run.mockReturnValue({...run.mock.results[0].value,stdout:'pg_dump (PostgreSQL) 17.1'})
 expect(postgresDumpIssues(run)[0].message).toContain('不是PostgreSQL 16')
})
it('体检入口拒绝会被URL规范化的数据库名',()=>{
 for(const name of ['.','..',' .. ']){
  const env=environment();delete env.DATABASE_URL
  Object.assign(env,{DATABASE_HOST:'localhost',DATABASE_USER:'app',DATABASE_PASSWORD:'SECRET_VALUE',DATABASE_NAME:name})
  expect(serverEnvironmentIssues(env)).toContainEqual(expect.objectContaining({key:'DATABASE_NAME',level:'error'}))
 }
})
it('健康检查区分安全失败信息，未知异常继续抛出',async()=>{
 const fetcher=vi.fn<typeof fetch>()
 fetcher.mockResolvedValueOnce(new Response('SECRET_VALUE',{status:502}))
 expect((await serverHealthIssue('https://api.test.invalid',fetcher))?.message).toContain('HTTP 502')
 fetcher.mockResolvedValueOnce(Response.json({ok:false,dependencies:{database:'ready',redis:'unavailable'}}))
 expect((await serverHealthIssue('https://api.test.invalid',fetcher))?.message).toContain('redis')
 fetcher.mockResolvedValueOnce(new Response('SECRET_VALUE'))
 expect((await serverHealthIssue('https://api.test.invalid',fetcher))?.message).toContain('JSON')
 fetcher.mockRejectedValueOnce(new DOMException('SECRET_VALUE','TimeoutError'))
 expect((await serverHealthIssue('https://api.test.invalid',fetcher))?.message).toContain('超时')
 fetcher.mockRejectedValueOnce(new Error('unexpected'))
 await expect(serverHealthIssue('https://api.test.invalid',fetcher)).rejects.toThrow('unexpected')
})

/** 在真实命令调度上验证写入开关；配置和宿主使用临时文件，外部检查均模拟。 */
it('默认不检查R2，联网只读，显式参数才写入，R2错误影响退出码',async()=>{
 mkdirSync('.tmp',{recursive:true})
 const directory=mkdtempSync(resolve('.tmp/doctor-dispatch-'));directories.push(directory)
 const env=environment()
 for(const [key,value] of Object.entries(env))vi.stubEnv(key,value)
 const envFile=resolve(directory,'test.env');writeFileSync(envFile,'APP_ENV=production\n',{mode:0o600})
 const service=resolve(directory,'pg_service.conf');writeFileSync(service,'[backup]\n',{mode:0o600})
 const dynamic=resolve(directory,'dynamic');mkdirSync(resolve(dynamic,'server'),{recursive:true});writeFileSync(resolve(dynamic,'server/dynamic-share-server.js'),'export {}')
 const runtime={project:'dispatch',listen:{host:'127.0.0.1',port:3200},limits:Object.fromEntries(['auth','upload','generation','diagnostics'].map(key=>[key,{count:10,seconds:60}]))}
 const host={runtime,dump:{service:'backup',serviceFile:service,schema:'public'},dynamicDirectory:dynamic}
 const apiHost=resolve(directory,'api.json'),taskHost=resolve(directory,'task.json')
 writeFileSync(apiHost,JSON.stringify(host),{mode:0o600})
 writeFileSync(taskHost,JSON.stringify({...host,task:{maintenanceIntervalMs:300000,failureScanIntervalMs:10000}}),{mode:0o600})
 // 运行时与构建是否安装由其他检查覆盖，此处仅隔离它们对退出码的影响。
 const originalStat=fs.statSync,originalAccess=fs.accessSync
 const fixtureStat=originalStat(apiHost)
 vi.spyOn(fs,'statSync').mockImplementation((...args)=>String(args[0]).startsWith('dist/')?fixtureStat:originalStat(...args))
 vi.spyOn(fs,'accessSync').mockImplementation((...args)=>{if(!String(args[0]).startsWith('dist/'))originalAccess(...args)})
 const packageManager=JSON.parse(fs.readFileSync(new URL('../../package.json',import.meta.url),'utf8')).packageManager
 vi.spyOn(childProcess,'spawnSync').mockImplementation(command=>({status:0,stdout:command==='pnpm'?packageManager.slice(5):'pg_dump (PostgreSQL) 16.6',stderr:'',pid:1,output:[],signal:null}))
 vi.spyOn(console,'log').mockImplementation(()=>{})
 const errorOutput=vi.spyOn(console,'error').mockImplementation(()=>{})
 const fetcher=vi.fn<typeof fetch>(async()=>Response.json({ok:true,dependencies:{database:'ready',redis:'ready'}}))
 vi.stubGlobal('fetch',fetcher)
 const check=vi.mocked(serverR2Issues);check.mockReset().mockResolvedValue([])
 const options={envFile,apiHost,taskHost,online:false,r2WriteTest:false}
 expect(await runServerDoctor(options)).toBe(0)
 expect(check).not.toHaveBeenCalled();expect(fetcher).not.toHaveBeenCalled()
 expect(await runServerDoctor({...options,online:true})).toBe(0)
 expect(check.mock.calls.at(-1)?.[1]).toBe(false)
 expect(fetcher).toHaveBeenCalledOnce();fetcher.mockClear()
 expect(await runServerDoctor({...options,r2WriteTest:true})).toBe(0)
 expect(check.mock.calls.at(-1)?.[1]).toBe(true)
 expect(fetcher).not.toHaveBeenCalled()
 expect(await runServerDoctor({...options,online:true,r2WriteTest:true})).toBe(0)
 expect(check.mock.calls.at(-1)?.[1]).toBe(true)
 check.mockResolvedValueOnce([{level:'error',key:'r2.list',message:'连接失败'}])
 expect(await runServerDoctor({...options,online:true})).toBe(1)
 const unexpected=new R2DoctorError(new TypeError('SECRET_VALUE'),[{level:'error',key:'r2.cleanup',message:'删除失败 SECRET_VALUE；手动清理 doctor-check/fixture.txt'}])
 check.mockRejectedValueOnce(unexpected)
 await expect(runServerDoctor({...options,r2WriteTest:true})).rejects.toBe(unexpected)
 expect(errorOutput.mock.calls.flat().join(' ')).toContain('doctor-check/fixture.txt')
 expect(errorOutput.mock.calls.flat().join(' ')).not.toContain('SECRET_VALUE')
})
