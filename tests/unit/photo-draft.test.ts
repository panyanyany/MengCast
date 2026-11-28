import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearDraft, loadDraft, saveDraft } from '#/lib/photo-draft'

// 最小IndexedDB夹具：异步请求与事务完成分开，检查条件清理和保存顺序的业务结果。
function database() {
  let current: unknown
  const db = { close() {}, transaction() {
    const transaction = { oncomplete: () => {}, objectStore: () => ({
      get() {
        const request = { result: current, onsuccess: () => {} }
        queueMicrotask(() => { request.onsuccess(); transaction.oncomplete() })
        return request
      },
      put(value: unknown) {
        current = value
        const request = { result: 'current' }
        queueMicrotask(() => transaction.oncomplete())
        return request
      },
      delete() {
        current = undefined
        const request = { result: undefined }
        queueMicrotask(() => transaction.oncomplete())
        return request
      },
    }) }
    return transaction
  } }
  vi.stubGlobal('indexedDB', { open() {
    const request = { result: db, onsuccess: () => {} }
    queueMicrotask(() => request.onsuccess())
    return request
  } })
}
const draft = (ownerId: string) => ({ ownerId, file: new Blob(['photo']), name: 'photo.jpg', type: 'image/jpeg',
  styleId: 'style', durationId: 'short', consent: true })

afterEach(() => vi.unstubAllGlobals())

describe('草稿条件清理', () => {
  it('退出Alice不能删除Bob已经保存的草稿', async () => {
    database()
    await saveDraft(draft('bob'))
    await clearDraft('alice')
    expect(await loadDraft()).toMatchObject({ ownerId: 'bob' })
  })

  it('有效退出清理自己的草稿，新账号之后保存不受影响', async () => {
    database()
    await saveDraft(draft('alice'))
    const cleanup = clearDraft('alice')
    const saved = saveDraft(draft('bob'))
    await Promise.all([cleanup, saved])
    expect(await loadDraft()).toMatchObject({ ownerId: 'bob' })
    await clearDraft('bob')
    expect(await loadDraft()).toBeNull()
  })

  it('生成准入后的清理仍按顺序删除已登记的保存', async () => {
    database()
    const saved = saveDraft(draft('alice'))
    const cleanup = clearDraft()
    await Promise.all([saved, cleanup])
    expect(await loadDraft()).toBeNull()
  })
})
