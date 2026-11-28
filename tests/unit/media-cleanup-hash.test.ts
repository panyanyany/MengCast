import { describe, expect, it } from 'vitest'
import { prepareMediaCleanupHash } from '../../src/server/media-cleanup-hash'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import type { StorageCapability, StoredObject } from '../../src/server/platform/contracts'

/** 明确的冻结来源，不从当前上传或任务行补值。 */
function operation(changes: Partial<MediaCleanupOperationRow> = {}): MediaCleanupOperationRow {
  return { id: 'report:one', kind: 'takedown', status: 'reserved', created_at: '2035', source_id: 'source',
    report_id: 'one', action: 'remove', admin_id: 'admin', resolution_note: null, source_upload_id: 'upload',
    source_user_id: 'owner', source_r2_key: 'uploads/frozen', source_sha256: null,
    source_upload_expired_at: null, sha256: null, prepared_at: null, completed_at: null,
    last_attempt_at: null, ...changes }
}

/** 使用真实Web字节流，分块输入防止把流对象或字符串代替内容做摘要。 */
function object(chunks: Uint8Array[]): StoredObject {
  return { body: new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  } }), size: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0), contentType: 'application/octet-stream' }
}

/** 只观察显式get边界，未知异常和真实流原样交给被测能力。 */
function storage(read: () => Promise<StoredObject | null>) {
  const keys: string[] = []
  const objects: Pick<StorageCapability, 'get'> = { async get(key) { keys.push(key); return read() } }
  return { objects, keys }
}

const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

describe('冻结清理来源hash准备', () => {
  for (const hash of ['known-hash', '']) it(`已知hash=${JSON.stringify(hash)}严格原值返回，零get且不读取其他来源`, async () => {
    const source = operation({ sha256: hash, source_sha256: 'different', source_r2_key: null })
    const before = structuredClone(source)
    const observed = storage(async () => { throw new Error('Known hash must not read storage') })
    expect(await prepareMediaCleanupHash(source, observed.objects)).toBe(hash)
    expect(observed.keys).toEqual([])
    expect(source).toEqual(before)
  })

  for (const expired of ['2035-01-01', '']) it(`冻结来源已过期=${JSON.stringify(expired)}仍未知，零get`, async () => {
    const observed = storage(async () => { throw new Error('Expired source must not read storage') })
    expect(await prepareMediaCleanupHash(operation({ source_upload_expired_at: expired }), observed.objects)).toBeNull()
    expect(observed.keys).toEqual([])
  })

  it('冻结key缺失不改取source id或当前upload，返回未知且零get', async () => {
    const observed = storage(async () => { throw new Error('Missing key must not read storage') })
    expect(await prepareMediaCleanupHash(operation({ source_r2_key: null }), observed.objects)).toBeNull()
    expect(observed.keys).toEqual([])
  })

  it('对象真实不存在保留未知，只查询冻结key，不改写operation', async () => {
    const source = operation(), before = structuredClone(source), observed = storage(async () => null)
    expect(await prepareMediaCleanupHash(source, observed.objects)).toBeNull()
    expect(observed.keys).toEqual(['uploads/frozen'])
    expect(source).toEqual(before)
  })

  for (const key of ['uploads/frozen', '']) it(`未知hash以真实分块字节计算，key=${JSON.stringify(key)}不被truthy过滤`, async () => {
    const source = operation({ source_r2_key: key }), before = structuredClone(source)
    const observed = storage(async () => object([new Uint8Array([97]), new Uint8Array([98, 99])]))
    expect(await prepareMediaCleanupHash(source, observed.objects)).toBe(abc)
    expect(observed.keys).toEqual([key])
    expect(source).toEqual(before)
  })

  it('真实空对象计算空内容摘要，不与不存在的对象混同', async () => {
    const observed = storage(async () => object([]))
    expect(await prepareMediaCleanupHash(operation(), observed.objects)).toBe(empty)
    expect(observed.keys).toEqual(['uploads/frozen'])
  })

  it('未知get错误保留原对象及stack，不兜底未知hash', async () => {
    const error = new Error('Storage get unavailable'), stack = error.stack
    const observed = storage(async () => { throw error })
    await expect(prepareMediaCleanupHash(operation(), observed.objects)).rejects.toBe(error)
    expect(error.stack).toBe(stack)
    expect(observed.keys).toEqual(['uploads/frozen'])
  })

  it('真实流读取到部分字节后失败保留原对象及stack，不对部分内容算摘要', async () => {
    const error = new Error('Storage body interrupted'), stack = error.stack
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      pulls++
      if (pulls === 1) controller.enqueue(new Uint8Array([97]))
      else controller.error(error)
    } })
    const observed = storage(async () => ({ body, size: 3, contentType: null }))
    await expect(prepareMediaCleanupHash(operation(), observed.objects)).rejects.toBe(error)
    expect(error.stack).toBe(stack)
    expect(pulls).toBe(2)
    expect(observed.keys).toEqual(['uploads/frozen'])
  })
})
