import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { createNativeOutputProcessing } from '#/server/platform/native-output-processing'
import { site } from '#/config/site'
import type { GenerationRow } from '#/server/domain/rows'

/** 实际S3 SDK发出IfMatch/range及已知长度流；不冒充外部R2验收。 */
it('S3条件覆盖拒绝旧版本及删除后的对象；range返回实际字节', async () => {
  const f = await createAccountS3Fixture()
  try {
    f.objects.set('out',new Uint8Array([1,2,3]))
    const old = (await f.outputStorage.head('out'))!
    const range = (await f.outputStorage.read('out',old.etag,{ offset: 1,length: 1 }))!
    expect(new Uint8Array(await new Response(range.body).arrayBuffer())).toEqual(new Uint8Array([2]))
    expect(await f.outputStorage.replace('out',old.etag,new Blob([new Uint8Array([4,5])]).stream(),2)).toBe(true)
    expect(await f.outputStorage.read('out',old.etag)).toBeNull()
    expect(await f.outputStorage.replace('out',old.etag,new Blob([new Uint8Array([6])]).stream(),1)).toBe(false)
    expect(f.objects.get('out')).toEqual(new Uint8Array([4,5]))
    const current = (await f.outputStorage.head('out'))!
    await f.storage.delete('out')
    expect(await f.outputStorage.replace('out',current.etag,new Blob([new Uint8Array([7])]).stream(),1)).toBe(false)
    expect(f.objects.has('out')).toBe(false)
  } finally { await f.close() }
})

it('VPS通过真实ffmpeg抽取样片帧，mock图片审核不替代抽帧能力', async () => {
  const f = await createAccountS3Fixture()
  const metadata = site.aiMetadata as { enabled: boolean }
  const previous = metadata.enabled
  try {
    metadata.enabled = false
    f.objects.set('out',new Uint8Array(await readFile('tests/fixtures/video-6s.mp4')))
    const process = createNativeOutputProcessing(f.storage,f.outputStorage,
      { APP_ENV: 'development',MODERATION_PROVIDER: 'mock',OUTPUT_MODERATION: 'frames' },'https://example.test')
    expect(await process({ id: 'g',template_id: 'none',duration_id: 'short',duration_seconds: 6 } as GenerationRow,'out')).toEqual({ allowed: true })
    expect(f.requests.filter(r => r.method === 'GET')).toHaveLength(1)
  } finally { metadata.enabled = previous; await f.close() }
})
