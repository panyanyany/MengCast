import { describe, expect, it } from 'vitest'
import { runMediaGcPage } from '../../src/server/media-gc'
import type { MediaGcState, MediaGcStore } from '../../src/server/media-gc-store'
import type { ObjectListCapability } from '../../src/server/platform/storage'

/** 受控对象能力只证明编排；真实数据库CAS及R2分页由后继运行时验证。 */
function fixture(keys = ['uploads/live', 'uploads/orphan']) {
  let state: MediaGcState = { prefix: 'uploads/', cursor: null, revision: 0 }
  const objects = new Set(keys), protectedKeys = new Set(['uploads/live'])
  const deletions: string[] = []
  const store: MediaGcStore = {
    async read() { return { ...state } },
    async isProtected(key) { return protectedKeys.has(key) },
    async advance(input) {
      if (input.revision !== state.revision) return null
      state = { prefix: input.prefix, cursor: input.nextCursor, revision: state.revision + 1 }
      return { ...state }
    },
  }
  const storage: ObjectListCapability & { delete(key: string): Promise<void> } = {
    async list(input) {
      expect(input).toEqual({ prefix: 'uploads/', limit: 90 })
      return { keys: [...objects], nextCursor: null }
    },
    async delete(key) { deletions.push(key); objects.delete(key) },
  }
  return { deps: { store, storage }, objects, protectedKeys, deletions, state: () => ({ ...state }) }
}

describe('对象GC单页执行', () => {
  it('逐键读取当前保护，只删孤儿；尾页推进revision，下一轮收迟到PUT', async () => {
    const f = fixture()
    expect(await runMediaGcPage(f.deps, 'uploads/')).toEqual({ scanned: 2, deleted: 1, advanced: true })
    expect([...f.objects]).toEqual(['uploads/live'])
    expect(f.state()).toEqual({ prefix: 'uploads/', cursor: null, revision: 1 })
    f.objects.add('uploads/late')
    await runMediaGcPage(f.deps, 'uploads/')
    expect([...f.objects]).toEqual(['uploads/live'])
    expect(f.state().revision).toBe(2)
  })
  it('部分删除失败保留原异常与游标，下一轮允许重复删除后完整收尾', async () => {
    const f = fixture(['uploads/a', 'uploads/b']), error = new Error('object delete failed')
    const remove = f.deps.storage.delete
    // 对象清单允许在删除后暂时仍返回旧键，重复delete必须安全。
    f.deps.storage.list = async () => ({ keys: ['uploads/a', 'uploads/b'], nextCursor: null })
    let failed = false
    f.deps.storage.delete = async key => {
      if (key === 'uploads/b' && !failed) { failed = true; throw error }
      await remove(key)
    }
    await expect(runMediaGcPage(f.deps, 'uploads/')).rejects.toBe(error)
    expect([...f.objects]).toEqual(['uploads/b'])
    expect(f.state().revision).toBe(0)
    await runMediaGcPage(f.deps, 'uploads/')
    expect([...f.objects]).toEqual([])
    expect(f.deletions.filter(key => key === 'uploads/a')).toHaveLength(2)
    expect(f.state().revision).toBe(1)
  })
  it.each([
    { keys: ['uploads/a', 'backups/private'], nextCursor: null },
    { keys: ['uploads/a', 'templates/source'], nextCursor: null },
    { keys: Array.from({ length: 91 }, (_, i) => `uploads/${i}`), nextCursor: null },
    { keys: ['uploads/a'], nextCursor: '' },
  ])('整页协议先验证，坏页零物理删除：%j', async page => {
    const f = fixture(['uploads/a'])
    f.deps.storage.list = async () => page
    await expect(runMediaGcPage(f.deps, 'uploads/')).rejects.toBeInstanceOf(Error)
    expect(f.deletions).toEqual([])
    expect(f.state().revision).toBe(0)
  })
  it('页内保护变化在删该键前重读，不沿用对象清单快照', async () => {
    const f = fixture(['uploads/a', 'uploads/b'])
    const remove = f.deps.storage.delete
    f.deps.storage.delete = async key => { await remove(key); f.protectedKeys.add('uploads/b') }
    await runMediaGcPage(f.deps, 'uploads/')
    expect([...f.objects]).toEqual(['uploads/b'])
  })
  it('不前进游标失败；非空opaque游标按原值传给对象服务', async () => {
    const f = fixture()
    f.deps.store.read = async () => ({ prefix: 'uploads/', cursor: 'opaque/😀', revision: 2 })
    f.deps.storage.list = async input => {
      expect(input.cursor).toBe('opaque/😀')
      return { keys: ['uploads/a'], nextCursor: 'opaque/😀' }
    }
    await expect(runMediaGcPage(f.deps, 'uploads/')).rejects.toBeInstanceOf(Error)
    expect(f.deletions).toEqual([])
  })
  it('CAS失配报告未推进，不覆盖别人的分页进度', async () => {
    const f = fixture(['uploads/orphan'])
    f.deps.store.advance = async () => null
    expect(await runMediaGcPage(f.deps, 'uploads/')).toEqual({ scanned: 1, deleted: 1, advanced: false })
    expect(f.state().revision).toBe(0)
  })
  it('权威读取原错误不能转换为可删除或成功空页', async () => {
    const f = fixture(), error = new Error('database failed')
    f.deps.store.isProtected = async () => { throw error }
    await expect(runMediaGcPage(f.deps, 'uploads/')).rejects.toBe(error)
    expect(f.deletions).toEqual([])
    expect(f.state().revision).toBe(0)
  })
})
