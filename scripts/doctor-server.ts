#!/usr/bin/env node
import {serverR2Issues,R2DoctorError} from './doctor-r2'
import {readFileSync,statSync,accessSync,constants} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createRequire} from 'node:module'
import {spawnSync,type SpawnSyncOptionsWithStringEncoding,type SpawnSyncReturns} from 'node:child_process'
import {readProjectEnvironment} from '../src/build/project-environment'
import {parseEnvironmentFile} from '../src/build/environment-file'
import {checkConfig,type ConfigIssue} from '../src/server/config-health'
import {site,sellingPlans} from '../src/config/site'
import {parseNativeHostInput} from '../src/runtime/native-host-input'
import {parseNativeTaskInput} from '../src/runtime/native-task-input'
import {POSTGRES_DUMP_BINARY} from '../src/server/platform/postgres-dump'
import {NativeConfigurationError} from '../src/runtime/native-config-values'

export interface ServerDoctorOptions {envFile:string;apiHost:string;taskHost:string;online:boolean;r2WriteTest?:boolean}
const defaults:ServerDoctorOptions={envFile:'.env',apiHost:'.local/runtime/api.json',taskHost:'.local/runtime/task.json',online:false,r2WriteTest:false}
const require=createRequire(import.meta.url)
class DoctorArgumentError extends Error {}

/** 参数指定输入文件和联网检查；仅显式R2读写参数允许临时对象写入。不会自动部署、迁移或修复配置。 */
export function serverDoctorOptions(args:string[]):ServerDoctorOptions {
  const options={...defaults}
  for(let i=0;i<args.length;i++){
    if(args[i]==='--r2-write-test'){options.r2WriteTest=true;continue}
    if(args[i]==='--online'){options.online=true;continue}
    const keys=new Map<string,'envFile'|'apiHost'|'taskHost'>([['--env-file','envFile'],['--api-host','apiHost'],['--task-host','taskHost']])
    const key=keys.get(args[i])
    if(!key||!args[i+1]||args[i+1].startsWith('--'))throw new DoctorArgumentError('参数无效；使用 --help 查看用法')
    options[key]=args[++i]
  }
  return options
}

/** 使用与后台一致的规则，一次列出缺项；不把已填写当作外部服务授权成功。 */
export function serverEnvironmentIssues(environment:Record<string,string|undefined>):ConfigIssue[]{
  const issues=checkConfig({target:'vps',vars:environment,secrets:environment,bindings:[],
    siteDomain:site.domain,
    packageIds:site.packages.map(item=>item.id),planIds:sellingPlans.map(item=>item.id)})
  if(environment.APP_ENV!=='production')issues.push({level:'error',key:'APP_ENV',message:'生产服务器必须设置 APP_ENV=production'})
  return issues
}

/** 只对密钥及连接地址脱敏，普通短值不能破坏修复命令。 */
export function safeDoctorMessage(message:string,environment:Record<string,string|undefined>):string {
  const values=[...new Set(Object.entries(environment).filter(([key])=>/(?:KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL|REDIS_URL)/.test(key)).flatMap(([,value])=>value?[value,...value.split(/\r?\n/).filter(line=>line.length>8)]:[]))].sort((a,b)=>b.length-a.length)
  for(const value of values)message=message.split(value).join('[已隐藏]')
  // 错误示范：替换全部环境值会把 FLAG=0 对应的 chmod 600 一并破坏。
  return message.replace(/https?:\/\/[^\s，；）]+|(?:postgres(?:ql)?|rediss?):\/\/[^\s，；）]+/g,'[地址已隐藏]').replace(/[\r\n]/g,' ').split(String.fromCharCode(27)).join(' ')
}

/** 只接受固定健康响应，不回显远端错误、跳转地址和可能含凭据的URL。 */
export async function serverHealthIssue(apiUrl:string|undefined,fetcher:typeof fetch=fetch):Promise<ConfigIssue|undefined>{
  const failure=(message:string):ConfigIssue=>({level:'error',key:'api.health',message})
  let url:URL
  try{url=new URL(apiUrl??'')}catch{return failure('API_URL不是合法HTTPS地址；请求未发送')}
  if(url.username||url.password||url.protocol!=='https:'||url.pathname!=='/'||url.search||url.hash)return failure('API_URL必须是无凭据的HTTPS origin；请求未发送')
  url.pathname='/api/health'
  let response:Response
  try{response=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(8000)})}
  catch(error){
    if(error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError'))return failure('API健康请求超时；检查服务和HTTPS代理')
    if(error instanceof TypeError)return failure('API健康请求失败；检查网络、TLS及HTTPS代理，禁止重定向')
    throw error
  }
  if(!response.ok)return failure(`API健康请求返回HTTP ${response.status}；检查HTTPS代理和服务端日志`)
  let data:unknown
  try{data=await response.json()}catch(error){
    if(error instanceof SyntaxError)return failure('API健康响应不是合法JSON；检查API路由及HTTPS代理')
    throw error
  }
  if(!data||typeof data!=='object'||!('ok' in data)||!('dependencies' in data))return failure('API健康响应结构无效；确认请求的是原生API')
  const dependencies=data.dependencies as Record<string,unknown>|null
  if(!dependencies||typeof dependencies!=='object')return failure('API健康响应缺少依赖状态')
  const unavailable=['database','redis'].filter(key=>dependencies[key]!=='ready')
  if(unavailable.length)return failure(`API依赖未就绪：${unavailable.join('、')}；查看服务端日志`)
  if(data.ok!==true)return failure('API健康状态未通过；查看服务端日志')
  return undefined
}

/** 检查磁盘存在和读取权限；只报告用途，不打印私有路径或文件内容。 */
function fileIssue(file:string,key:string,description:string,privateFile=false):ConfigIssue[]{
  try{
    const stat=statSync(file)
    if(!stat.isFile()||!stat.size)return [{level:'error',key,message:`${description}不是非空文件；准备该文件后重新运行`}]
    accessSync(file,constants.R_OK)
    return privateFile&&(stat.mode&0o077)?[{level:'warn',key,message:`${description}可被其他用户或组读取，建议 chmod 600`}]:[]
  }catch(error){
    const code=(error as NodeJS.ErrnoException).code
    if(!code)throw error
    return [{level:'error',key,message:`${description}检查失败（stat/access: ${code}）；核对文件是否存在及读取权限`}]
  }
}

/** 校验宿主时复用真正的启动解析器，不启动消费者、定时任务或数据库连接。 */
export function serverHostIssues(environment:Record<string,string|undefined>,options:ServerDoctorOptions):ConfigIssue[]{
  const issues:ConfigIssue[]=[],parsed:ReturnType<typeof parseNativeHostInput>[]=[]
  for(const [key,file,parse] of [['api',options.apiHost,parseNativeHostInput],['task',options.taskHost,parseNativeTaskInput]] as const){
    const files=fileIssue(file,`${key}.host`,`${key}私有宿主JSON`,true)
    issues.push(...files)
    if(files.some(issue=>issue.level==='error'))continue
    try{
      const input=parse(environment,readFileSync(file,'utf8'));parsed.push(input)
      issues.push(...fileIssue(input.dump.connection.serviceFile,`${key}.dump.serviceFile`,'PostgreSQL备份连接配置',true))
      if(key==='api'){
        if(!input.dynamicDirectory)issues.push({level:'error',key:'api.dynamicDirectory',message:'完整网站API需要dynamicDirectory，指向dist/dynamic-share'})
        else issues.push(...fileIssue(resolve(input.dynamicDirectory,'server/dynamic-share-server.js'),'api.dynamicDirectory','动态分享服务构建产物'))
      }
    }catch(error){
      if(!(error instanceof NativeConfigurationError))throw error
      issues.push({level:'error',key:`${key}.${error.key}`,message:`${error.message}；修复后重新检查其余宿主字段`})
    }
  }
  if(parsed.length===2&&parsed[0].configuration.project!==parsed[1].configuration.project)issues.push({level:'error',key:'runtime.project',message:'API与任务进程的project必须相同，否则队列命名空间不一致'})
  return issues
}

/** 只查询版本或安装路径，不安装软件、不启动浏览器，也不打印工具stderr。 */
export function postgresDumpIssues(run:(command:string,args:string[],options:SpawnSyncOptionsWithStringEncoding)=>SpawnSyncReturns<string>=spawnSync):ConfigIssue[]{
  const result=run(POSTGRES_DUMP_BINARY,['--version'],{encoding:'utf8',timeout:5000})
  if(result.status!==0)return [{level:'error',key:'pg_dump',message:'实际备份工具不可执行；安装PostgreSQL 16客户端到约定路径'}]
  if(!/^pg_dump \(PostgreSQL\) 16(?:\.|\s|$)/.test(String(result.stdout).trim()))return [{level:'error',key:'pg_dump',message:'实际备份工具不是PostgreSQL 16；核对客户端安装'}]
  return []
}

/** 汇总运行时、实际备份工具和构建产物检查。 */
function runtimeIssues():ConfigIssue[]{
  const issues:ConfigIssue[]=[]
  if(Number(process.versions.node.split('.')[0])<24)issues.push({level:'error',key:'node',message:'需要Node.js 24或更新版本'})
  const version=spawnSync('pnpm',['--version'],{encoding:'utf8',timeout:5000})
  const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
  if(version.status!==0||`pnpm@${version.stdout.trim()}`!==pkg.packageManager)issues.push({level:'error',key:'pnpm',message:'pnpm版本与package.json不一致；运行corepack enable并安装项目指定版本'})
  for(const name of ['pg','ioredis','bullmq','@aws-sdk/client-s3','tsx']){
    try{require.resolve(name)}catch{issues.push({level:'error',key:`dependency.${name}`,message:'缺少项目依赖；运行pnpm install --frozen-lockfile（包含开发依赖）'})}
  }
  issues.push(...postgresDumpIssues())
  for(const [file,key] of [['dist/frontend/client/index.html','build.frontend'],['dist/native-api/main.mjs','build.api'],['dist/native-task/main.mjs','build.task']])issues.push(...fileIssue(file,key,'VPS构建产物（DEPLOY_TARGET=vps pnpm build:full）'))
  return issues
}

/** 命令默认只读；显式R2读写参数仅操作唯一临时对象。进程环境覆盖.env，与项目现有Node工具保持一致。 */
export async function runServerDoctor(options:ServerDoctorOptions):Promise<number>{
  const files=fileIssue(options.envFile,'envFile','环境配置文件',true)
  const issues:ConfigIssue[]=[...files]
  let environment:Record<string,string|undefined>={}
  if(files.some(issue=>issue.level==='error')){
    issues.push({level:'warn',key:'configuration',message:'环境文件不可用，配置、宿主及联网检查未执行；继续检查运行时和构建产物'})
  }else{
    const source=readFileSync(options.envFile,'utf8'),parsed=parseEnvironmentFile(source)
    environment=readProjectEnvironment(process.env,options.envFile)
    issues.push(...parsed.errors.map(message=>({level:'error' as const,key:'envFile',message})))
    const names=parsed.entries.map(([key])=>key)
    for(const name of new Set(names.filter((key,index)=>names.indexOf(key)!==index)))issues.push({level:'error',key:name,message:'环境文件中重复声明，请合并为唯一值'})
    issues.push(...serverEnvironmentIssues(environment),...serverHostIssues(environment,options))
    if(options.online){const health=await serverHealthIssue(environment.API_URL);if(health)issues.push(health);else console.log('✓ api.health PostgreSQL与Redis健康检查通过')}
    else issues.push({level:'warn',key:'api.health',message:'未联网验证；服务启动后加 --online 检查API、PostgreSQL和Redis'})
    if(options.online||options.r2WriteTest){
      let storage:ConfigIssue[]
      try{storage=await serverR2Issues(environment,options.r2WriteTest)}catch(error){
        // 未知异常交给CLI打印安全调用位置；先保留清理结果，避免退出时丢失残留对象提示。
        if(error instanceof R2DoctorError)for(const issue of error.issues)console.error(`✗ ${issue.key} ${safeDoctorMessage(issue.message,environment)}`)
        throw error
      }
      issues.push(...storage)
      if(!storage.length)console.log(options.r2WriteTest?'✓ r2.readwrite 临时对象写入、读回核对与删除通过':'✓ r2.list R2连接与列举通过；对象读写未验证')
    }else issues.push({level:'warn',key:'r2.check',message:'R2权限未验证；加 --online 检查连接与列举，或 --r2-write-test 检查临时对象读写及删除'})
  }
  issues.push(...runtimeIssues())
  console.log(`原生VPS环境检查（${options.r2WriteTest?'含R2临时对象读写':'只读'}；进程环境优先于环境文件）`)
  for(const issue of issues)console.log(`${issue.level==='error'?'✗':'!'} ${issue.key} ${safeDoctorMessage(issue.message,environment)}`)
  const errors=issues.filter(issue=>issue.level==='error').length
  console.log(`\n${errors}个错误，${issues.length-errors}个提醒。${errors?'请修复错误后重新检查。':'本次检查未发现配置错误。'}`)
  console.log('检查边界：未验证数据库迁移、R2未执行的权限操作、备份可恢复性、worker存活、浏览器系统库及第三方服务配额/回调；构建文件存在也不代表配置已重新构建。')
  return errors?1:0
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv.includes('--help'))console.log('用法：pnpm doctor:server [--env-file .env] [--api-host .local/runtime/api.json] [--task-host .local/runtime/task.json] [--online] [--r2-write-test]\n需要Node.js 24及完整项目依赖；默认只读；--online增加R2列举，--r2-write-test写入唯一临时对象、读回核对并删除。不输出密钥和连接串，不安装软件或执行迁移。')
  else try{process.exitCode=await runServerDoctor(serverDoctorOptions(process.argv.slice(2)))}
  catch(error){
    if(error instanceof DoctorArgumentError)console.error(error.message)
    else{
      // 未知异常不伪装成配置错误；保留调用位置，异常正文可能携带凭据而不直接输出。
      console.error('环境检查器异常，请根据以下调用位置排查')
      if(error instanceof Error){
        const code=(error as NodeJS.ErrnoException).code
        if(code&&/^[A-Z0-9_]+$/.test(code))console.error(`文件操作错误码：${code}`)
        for(const frame of error.stack?.split('\n').filter(line=>/^\s+at /.test(line))??[])console.error(frame)
      }
    }
    process.exitCode=1
  }
}
