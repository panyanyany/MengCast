import type { StorageCapability } from './contracts'

/** HTTP读取保留条件请求的无正文结果，不改变普通get的非空流合同。 */
export interface HttpStoredObject {
  body: ReadableStream<Uint8Array> | null
  size: number
  headers: Headers
  range?: { offset?: number; length?: number; suffix?: number }
  status?: 200 | 206 | 304
}

/** 已知HTTP拒绝不伪造对象正文或长度；416总长来自真实Content-Range。 */
export interface HttpStorageRejection {
  body: null
  headers: Headers
  status: 412 | 416
}

/** 普通读取仍供摘要与清理使用；HTTP读取单独保留范围和条件元数据。 */
export interface HttpStorageCapability extends StorageCapability {
  getHttp(key: string, headers: Headers): Promise<HttpStoredObject | HttpStorageRejection | null>
}

/** 有界对象分页独立于HTTP能力；cursor为不透明令牌，不提供删除授权。 */
export interface ObjectListCapability {
  list(input: { prefix: string; cursor?: string; limit: 90 }): Promise<{ keys: string[]; nextCursor: string | null }>
}

/** 两种协议共享最小分页校验；缺字段、额外对象或无效游标不能伪装成成功空页。 */
export function objectListPage(keys: unknown, truncated: unknown, cursor: unknown): { keys: string[]; nextCursor: string | null } {
  if (!Array.isArray(keys) || keys.length > 90 || typeof truncated !== 'boolean'
    || (truncated ? typeof cursor !== 'string' || cursor.length === 0 : cursor !== undefined && cursor !== null)) {
    throw new Error('Invalid object list page')
  }
  const checked = keys.map(key => {
    if (typeof key !== 'string') throw new Error('Invalid object list key')
    return key
  })
  return { keys: checked, nextCursor: typeof cursor === 'string' ? cursor : null }
}
