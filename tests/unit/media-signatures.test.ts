import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import { generationUrls, signedUploadUrl, jobToken, templateSourceUrl, verifyUploadSignature } from '#/server/media-signatures'
import * as legacy from '#/server/media'

const config = { SITE_URL: 'https://media.example/', SESSION_SECRET: 'independent-signature-fixture-secret' }
/** Node独立HMAC证明现有协议字节，普通配置不含平台句柄。 */
it('固定upload/job字节及旧导出保持兼容', async () => {
  const issued = Date.parse('2035-01-01T00:00:00Z'), exp = Math.floor(issued / 1000) + 7200
  const signature = createHmac('sha256', config.SESSION_SECRET).update(`upload:upload-id:${exp}`).digest('base64url')
  const upload = `https://media.example/media/uploads/upload-id?exp=${exp}&sig=${signature}`
  const token = createHmac('sha256', config.SESSION_SECRET).update('job:generation-id').digest('base64url')
  expect(await signedUploadUrl(config, 'upload-id', issued)).toBe(upload)
  expect(await jobToken(config, 'generation-id')).toBe(token)
  expect(await legacy.signedUploadUrl(config, 'upload-id', issued)).toBe(upload)
  expect(await legacy.jobToken(config, 'generation-id')).toBe(token)
  expect(templateSourceUrl(config, 'source.mp4')).toBe('https://media.example/media/templates/source.mp4')
  expect(legacy.templateSourceUrl(config, 'source.mp4')).toBe(templateSourceUrl(config, 'source.mp4'))
  expect(await verifyUploadSignature(config, 'upload-id', String(exp), signature)).toBe(true)
})

it('production弱密钥在签名前拒绝', async () => {
  const weak = { SITE_URL: 'https://media.example', SESSION_SECRET: 'weak', APP_ENV: 'production' }
  await expect(signedUploadUrl(weak, 'upload-id')).rejects.toMatchObject({ status: 503, code: 'server_misconfigured' })
  await expect(jobToken(weak, 'generation-id')).rejects.toMatchObject({ status: 503, code: 'server_misconfigured' })
})

/** 双origin独立核对签名字节，网站地址不得承载后端媒体。 */
it('网站与API分离时签名上传与模板指向API', async () => {
  const split = { ...config, SITE_URL: 'https://website.example', API_URL: 'https://api.example/' }
  const issued = Date.parse('2035-01-01T00:00:00Z'), exp = Math.floor(issued / 1000) + 7200
  const sig = createHmac('sha256', config.SESSION_SECRET).update(`upload:upload-id:${exp}`).digest('base64url')
  expect(await signedUploadUrl(split, 'upload-id', issued)).toBe(`https://api.example/media/uploads/upload-id?exp=${exp}&sig=${sig}`)
  expect(templateSourceUrl(split, 'source.mp4')).toBe('https://api.example/media/templates/source.mp4')
})

/** 回调参数仍按URL协议编码，错误配置及时失败且不回显凭据。 */
it('分离回调按API生成且坏origin不静默回退', async () => {
  const split = { ...config, SITE_URL: 'https://website.example', API_URL: 'https://api.example' }
  const callback = new URL(generationUrls(split).generationCallback('fal', 'gen &中文', 'token=+'))
  expect(callback.origin).toBe('https://api.example')
  expect(callback.pathname).toBe('/api/webhooks/fal')
  expect([...callback.searchParams]).toEqual([['gen', 'gen &中文'], ['token', 'token=+']])
  const invalid = { ...split, API_URL: 'https://user:private@api.example' }
  expect(() => templateSourceUrl(invalid, 'source.mp4')).toThrow(/^Invalid public origin$/)
  await expect(signedUploadUrl(invalid, 'upload-id')).rejects.toThrow(/^Invalid public origin$/)
  expect(templateSourceUrl({ ...config, API_URL: '  ' }, 'source.mp4')).toBe('https://media.example/media/templates/source.mp4')
})
