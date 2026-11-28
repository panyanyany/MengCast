import { randomUUID } from 'node:crypto'
import { S3Client, ListObjectsV2Command, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, S3ServiceException } from '@aws-sdk/client-s3'
import { optional } from '../src/runtime/native-config-values'
import type { ConfigIssue } from '../src/server/config-health'

const networkCodes = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']

/** 非预期异常保留原调用位置，并携带清理结果；不把可能含凭据的正文打印到终端。 */
export class R2DoctorError extends Error {
  constructor(cause: unknown, readonly issues: ConfigIssue[]) {
    super('R2检查器发生非预期异常', { cause })
    if (cause instanceof Error) this.stack = [this.message, ...(cause.stack?.split('\n').filter(line => /^\s+at /.test(line)) ?? [])].join('\n')
  }
}

/** 只将SDK服务错误、超时和已知网络故障作为可诊断的外部失败。 */
function expectedFailure(error: unknown): boolean {
  if (error instanceof S3ServiceException) return true
  if (!(error instanceof Error)) return false
  return ['TimeoutError', 'AbortError'].includes(error.name)
    || ('code' in error && typeof error.code === 'string' && networkCodes.includes(error.code))
}

/** 只输出固定阶段和SDK标准错误名、网络错误码及状态，不输出请求、凭据或供应商响应正文。 */
function diagnostic(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const name = 'name' in error && typeof error.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'UnknownError'
  const metadata = '$metadata' in error ? error.$metadata : undefined
  const status = metadata && typeof metadata === 'object' && 'httpStatusCode' in metadata ? metadata.httpStatusCode : undefined
  // 错误示范：直接输出message可能泄露凭据；仅允许已知网络错误码。
  const code = 'code' in error && typeof error.code === 'string' && networkCodes.includes(error.code) ? error.code : undefined
  return `${name}${code ? `，${code}` : ''}${typeof status === 'number' ? `，HTTP ${status}` : ''}`
}

/** 直接验证实例R2凭据；只读模式只列举，读写模式仅操作本次唯一临时对象。 */
export async function serverR2Issues(environment: Record<string, string | undefined>, writeTest = false): Promise<ConfigIssue[]> {
  const keys = ['R2_ENDPOINT', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']
  // 与正式服务复用取值规则，校验和请求始终使用同一份去空白配置。
  environment = Object.fromEntries(keys.map(key => [key, optional(environment, key)]))
  const issues: ConfigIssue[] = []
  if (keys.some(key => !environment[key])) return [{ level: 'error', key: 'r2.configuration', message: 'R2检查未执行；请填写R2_ENDPOINT、R2_BUCKET_NAME及访问凭据' }]
  try {
    const endpoint = new URL(environment.R2_ENDPOINT!)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error('invalid endpoint')
  } catch { return [{ level: 'error', key: 'r2.configuration', message: 'R2检查未执行；R2_ENDPOINT须为不含认证、路径或查询参数的HTTPS地址' }] }
  const client = new S3Client({ endpoint: environment.R2_ENDPOINT, region: 'auto', forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: environment.R2_ACCESS_KEY_ID!, secretAccessKey: environment.R2_SECRET_ACCESS_KEY! },
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 3000, requestTimeout: 8000, socketTimeout: 8000, throwOnRequestTimeout: true } })
  const bucket = environment.R2_BUCKET_NAME!
  const key = `doctor-check/${randomUUID()}.txt`
  const payload = `r2-doctor:${randomUUID()}`
  let attemptedWrite = false
  let stage = 'list'
  let unexpected: { cause: unknown } | undefined
  try {
    if (!writeTest) {
      // 不输出已有对象名，也不把列举权限误称为对象读取权限。
      await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: 'doctor-check/', MaxKeys: 1 }), { abortSignal: AbortSignal.timeout(8000) })
    } else {
      stage = 'write'
      attemptedWrite = true
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: payload, ContentType: 'text/plain' }), { abortSignal: AbortSignal.timeout(8000) })
      stage = 'read'
      const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: 'bytes=0-127' }), { abortSignal: AbortSignal.timeout(8000) })
      const value = await object.Body?.transformToString()
      if (value !== payload) issues.push({ level: 'error', key: 'r2.read', message: 'R2临时对象读回内容与写入内容不一致' })
    }
  } catch (error) {
    if (!expectedFailure(error)) unexpected = { cause: error }
    issues.push({ level: 'error', key: `r2.${stage}`, message: !expectedFailure(error) ? 'R2检查器发生非预期异常；根据调用位置排查' : `R2${stage === 'list' ? '连接或列举' : stage === 'write' ? '写入' : '读取'}检查失败（${diagnostic(error)}）；检查网络、桶名及凭据权限` })
  } finally {
    // 写入超时也可能已经落盘；清理使用独立期限，不能复用已取消的signal。
    if (attemptedWrite) {
      try { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(8000) }) }
      catch (error) {
        // 错误示范：清理异常不能覆盖原始异常，也不能丢失待清理对象的位置。
        if (!expectedFailure(error) && !unexpected) unexpected = { cause: error }
        issues.push({ level: 'error', key: 'r2.cleanup', message: `R2临时对象删除失败（${diagnostic(error)}）；请手动清理对象 ${key}` })
      }
    }
    client.destroy()
  }
  if (unexpected) throw new R2DoctorError(unexpected.cause, issues)
  return issues
}
