export type MediaGcPrefix = 'uploads/' | 'outputs/'
export interface MediaGcState { prefix: MediaGcPrefix; cursor: string | null; revision: number }
/** 权威保护仅供逐键检查；状态CAS不授予对象删除或跨I/O事务。 */
export interface MediaGcStore {
  read(prefix: MediaGcPrefix): Promise<MediaGcState>
  advance(input: { prefix: MediaGcPrefix; revision: number; nextCursor: string | null }): Promise<MediaGcState | null>
  isProtected(key: string): Promise<boolean>
}
/** 运行时同样拒绝非媒体前缀，不能把类型断言当作授权。 */
export function assertMediaGcPrefix(prefix: string): asserts prefix is MediaGcPrefix {
  if (prefix !== 'uploads/' && prefix !== 'outputs/') throw new Error('Invalid media GC prefix')
}
