import * as shares from '../shares'
import type { ShareDependencies, ShareReadDependencies } from '../shares'
import { getModerationProvider } from '../moderation'
import { createD1GenerationAccessStore } from './database/generation-access-store'

/** 只读分享不要求对象写入或审核配置。 */
function readDependencies(source: Env | ShareReadDependencies): ShareReadDependencies {
  return 'store' in source ? source : { store: createD1GenerationAccessStore(source.DB) }
}

/** 封面审核按需选择；保留先媒体后数据库的业务边界。 */
function dependencies(source: Env | ShareDependencies): ShareDependencies {
  if ('store' in source) return source
  return { store: createD1GenerationAccessStore(source.DB),
    poster: { put: async (key, bytes) => { await source.MEDIA.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } }) },
      delete: async key => { await source.MEDIA.delete(key) } },
    checkImage: input => getModerationProvider(source).checkImage(input) }
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never

/** 默认Workers复用共用分享业务。 */
export function findSharedGeneration(source: Env | ShareReadDependencies, ...args: Tail<Parameters<typeof shares.findSharedGeneration>>) {
  return shares.findSharedGeneration(readDependencies(source), ...args)
}

/** 默认Workers复用共用分享业务。 */
export function loadShare(source: Env | ShareReadDependencies, ...args: Tail<Parameters<typeof shares.loadShare>>) {
  return shares.loadShare(readDependencies(source), ...args)
}

/** 默认Workers复用共用分享业务。 */
export function readSharePoster(source: Env | ShareDependencies, ...args: Tail<Parameters<typeof shares.readSharePoster>>) {
  return shares.readSharePoster(dependencies(source), ...args)
}

/** 默认Workers复用共用分享业务。 */
export function startShare(source: Env | ShareDependencies, ...args: Tail<Parameters<typeof shares.startShare>>) {
  return shares.startShare(dependencies(source), ...args)
}

/** 默认Workers复用共用分享业务。 */
export function stopShare(source: Env | ShareDependencies, ...args: Tail<Parameters<typeof shares.stopShare>>) {
  return shares.stopShare(dependencies(source), ...args)
}
