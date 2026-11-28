import { expect, it } from 'vitest'
import { createAccountS3Fixture } from '../integration/native-account-s3-fixture'

it('隔离S3端点保留真实SDK写入MIME，删除对象同时清除元数据', async () => {
  const fixture = await createAccountS3Fixture()
  try {
    await fixture.storage.put('uploads/photo.jpg', new Blob(['photo']).stream(), 'image/jpeg')
    const read = await fixture.storage.get('uploads/photo.jpg')
    expect(read?.contentType).toBe('image/jpeg')
    expect(await new Response(read!.body).text()).toBe('photo')
    const head = await fetch(`${fixture.endpoint}/bucket/uploads/photo.jpg`, { method: 'HEAD' })
    expect(head.headers.get('content-type')).toBe('image/jpeg')
    await fixture.storage.delete('uploads/photo.jpg')
    fixture.objects.set('uploads/photo.jpg', new TextEncoder().encode('replacement'))
    const replacement = await fixture.storage.get('uploads/photo.jpg')
    expect(replacement?.contentType).toBe('application/octet-stream')
    expect(await new Response(replacement!.body).text()).toBe('replacement')
  } finally { await fixture.close() }
})
