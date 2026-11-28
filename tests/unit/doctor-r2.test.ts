import { afterEach, expect, it, vi } from 'vitest'
import { S3Client, ListObjectsV2Command, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, S3ServiceException } from '@aws-sdk/client-s3'
import { serverR2Issues, R2DoctorError } from '../../scripts/doctor-r2'

const environment = () => ({ R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com', R2_BUCKET_NAME: 'test-bucket', R2_ACCESS_KEY_ID: 'private-access', R2_SECRET_ACCESS_KEY: 'private-secret' })
afterEach(() => vi.restoreAllMocks())

it('只读检查只列举指定前缀，不读取或修改现有对象，并释放客户端', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({}))
  const destroy = vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  expect(await serverR2Issues(environment())).toEqual([])
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0][0]).toBeInstanceOf(ListObjectsV2Command)
  expect(send.mock.calls[0][0].input).toMatchObject({ Prefix: 'doctor-check/', MaxKeys: 1 })
  expect(destroy).toHaveBeenCalledOnce()
})

it('显式读写检查仅操作同一个随机对象，验证真实读回内容后删除', async () => {
  let payload: unknown
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof PutObjectCommand) payload = command.input.Body
    if (command instanceof GetObjectCommand) return { Body: { transformToString: async () => payload } }
    return {}
  })
  vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  expect(await serverR2Issues(environment(), true)).toEqual([])
  const commands = send.mock.calls.map(call => call[0])
  expect(commands.map(command => command.constructor.name)).toEqual(['PutObjectCommand', 'GetObjectCommand', 'DeleteObjectCommand'])
  const keys = commands.map(command => 'Key' in command.input ? command.input.Key : undefined)
  expect(new Set(keys).size).toBe(1)
  expect(keys[0]).toMatch(/^doctor-check\/[a-f0-9-]+\.txt$/)
})

it('写入超时仍删除临时对象，清理失败单独报告且不泄露错误正文', async () => {
  const error = Object.assign(new Error('private-secret response body'), { name: 'TimeoutError' })
  const send = vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(error)
  const destroy = vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  const issues = await serverR2Issues(environment(), true)
  expect(issues.map(issue => issue.key)).toEqual(['r2.write', 'r2.cleanup'])
  expect(send.mock.calls[1][0]).toBeInstanceOf(DeleteObjectCommand)
  expect(send.mock.calls[0][1]?.abortSignal).not.toBe(send.mock.calls[1][1]?.abortSignal)
  expect(JSON.stringify(issues)).not.toContain('private-secret')
  expect(destroy).toHaveBeenCalledOnce()
})

it('读回不一致或读取失败均返回错误并执行清理', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send')
  vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  for (const fail of [false, true]) {
    send.mockReset().mockImplementation(async command => {
      if (command instanceof GetObjectCommand) {
        if (fail) throw new S3ServiceException({name:'AccessDenied',message:'private-secret',$fault:'client',$metadata:{httpStatusCode:403}})
        return { Body: { transformToString: async () => 'wrong content' } }
      }
      return {}
    })
    const issues = await serverR2Issues(environment(), true)
    expect(issues.map(issue => issue.key)).toEqual(['r2.read'])
    expect(send.mock.calls.at(-1)?.[0]).toBeInstanceOf(DeleteObjectCommand)
    expect(JSON.stringify(issues)).not.toContain('private-secret')
  }
})

it('缺失配置或非法地址不发送请求；列举被拒绝时安全报告失败', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(new S3ServiceException({name:'AccessDenied',message:'private-secret',$fault:'client',$metadata:{httpStatusCode:403}}))
  vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  expect((await serverR2Issues({}))[0].key).toBe('r2.configuration')
  expect((await serverR2Issues({ ...environment(), R2_ENDPOINT: 'https://private-secret@example.com' }))[0].key).toBe('r2.configuration')
  expect((await serverR2Issues({ ...environment(), R2_ENDPOINT: 'http://account.r2.cloudflarestorage.com' }))[0].key).toBe('r2.configuration')
  expect(send).not.toHaveBeenCalled()
  const issues = await serverR2Issues(environment())
  expect(issues[0]).toMatchObject({ key: 'r2.list', message: expect.stringContaining('HTTP 403') })
  expect(JSON.stringify(issues)).not.toContain('private-secret')
})

it('配置首尾空白与正式服务一致，客户端和请求使用规范化值', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({}))
  const destroy = vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  const env = Object.fromEntries(Object.entries(environment()).map(([key, value]) => [key, ` ${value} `]))
  expect(await serverR2Issues(env)).toEqual([])
  expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: 'test-bucket' })
  const client = destroy.mock.instances[0]
  if (!(client instanceof S3Client)) throw new Error('未捕获S3客户端')
  expect(await client.config.credentials()).toMatchObject({ accessKeyId: 'private-access', secretAccessKey: 'private-secret' })
  expect(await client.config.endpoint?.()).toMatchObject({ hostname: 'account.r2.cloudflarestorage.com' })
})

it('已知网络错误码帮助定位，原始正文继续隐藏', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send')
  vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
    send.mockRejectedValueOnce(Object.assign(new Error('private-secret response'), { code }))
    const output = JSON.stringify(await serverR2Issues(environment()))
    expect(output).not.toContain('private-secret')
    if (code !== 'private-secret') expect(output).toContain(code)
  }
})

// 未知代码错误必须在清理后保留原调用位置，不能误报为凭据或网络问题。
it('非预期读取异常保留原栈且清理失败不覆盖原始异常', async () => {
  const original = new TypeError('private-secret original')
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof GetObjectCommand) throw original
    if (command instanceof DeleteObjectCommand) throw new Error('private-secret cleanup')
    return {}
  })
  const destroy = vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  const error = await serverR2Issues(environment(), true).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(R2DoctorError)
  if (!(error instanceof R2DoctorError)) throw new Error('未捕获检查器异常')
  expect(error.cause).toBe(original)
  expect(error.stack).toContain('doctor-r2.test.ts')
  expect(error.stack).not.toContain('private-secret')
  expect(error.issues.map(issue => issue.key)).toEqual(['r2.read', 'r2.cleanup'])
  expect(error.issues[1].message).toMatch(/doctor-check\/[a-f0-9-]+\.txt/)
  expect(send.mock.calls.at(-1)?.[0]).toBeInstanceOf(DeleteObjectCommand)
  expect(destroy).toHaveBeenCalledOnce()
})
it('单独清理阶段发生非预期异常也向上抛出', async () => {
  let payload: unknown
  const original = new TypeError('private-secret cleanup')
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof PutObjectCommand) payload = command.input.Body
    if (command instanceof GetObjectCommand) return {Body:{transformToString:async()=>payload}}
    if (command instanceof DeleteObjectCommand) throw original
    return {}
  })
  vi.spyOn(S3Client.prototype, 'destroy').mockImplementation(() => {})
  await expect(serverR2Issues(environment(), true)).rejects.toMatchObject({cause:original,issues:[expect.objectContaining({key:'r2.cleanup'})]})
})
