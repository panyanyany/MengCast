// 生成器草稿：访客先选照片、风格和时长，登录或买积分的整页跳转之后还能接着用。
// 只存在本浏览器的 IndexedDB 里（单一 key），开始生成后清除，超过 24 小时也视为不存在。
// IndexedDB 不可用（隐私模式等）时只 console.warn，当作没有草稿，不影响生成器本身。
export type PhotoDraft = {
  ownerId: string | null
  file: Blob
  name: string
  type: string
  styleId: string
  durationId: string
  consent: boolean
  savedAt: number
}

const DB_NAME = 'photo-draft'
const STORE = 'draft'
const KEY = 'current'
export const DRAFT_TTL_MS = 24 * 3600_000

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('indexedDB unavailable'))
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('indexedDB blocked'))
  })
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const request = action(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(request.result)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

// 单队列保持保存与退出清理的调用顺序，避免晚完成的旧保存把草稿写回来。
let mutation: Promise<void> = Promise.resolve()
function mutate(action: () => Promise<unknown>): Promise<void> {
  mutation = mutation.then(action).then(() => {}, error => { console.warn('photo draft mutation failed', error) })
  return mutation
}

export async function saveDraft(draft: Omit<PhotoDraft, 'savedAt'>): Promise<void> {
  await mutate(() => run('readwrite', store => store.put({ ...draft, savedAt: Date.now() }, KEY)))
}

export async function loadDraft(): Promise<PhotoDraft | null> {
  await mutation
  try {
    const draft = await run<PhotoDraft | undefined>('readonly', (store) => store.get(KEY))
    if (!draft || !(draft.file instanceof Blob)) return null
    if (Date.now() - draft.savedAt > DRAFT_TTL_MS) {
      await clearDraft()
      return null
    }
    return draft
  } catch (error) {
    console.warn('photo draft load failed', error)
    return null
  }
}

/** 退出只删除原账号的草稿；读取和条件删除共用事务，不能误删另一账号。 */
export async function clearDraft(ownerId?: string | null): Promise<void> {
  await mutate(() => run('readwrite', store => {
    if (ownerId === undefined) return store.delete(KEY)
    const request = store.get(KEY)
    request.onsuccess = () => {
      const draft = request.result as PhotoDraft | undefined
      if (draft && draft.ownerId === ownerId) store.delete(KEY)
    }
    return request
  }))
}
