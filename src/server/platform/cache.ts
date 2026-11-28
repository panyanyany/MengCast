import type { CacheCapability } from './contracts'
export type { CacheCapability } from './contracts'

/** 告警去重与普通缓存分开；KV不提供Redis的原子领取保证。 */
export interface AlertDedupeCapability {
  readonly consistency: 'best-effort' | 'atomic'
  claim(key: string, ttlSeconds: number): Promise<boolean>
}

/** 仅清理所属缓存用途；SCAN期间并发写入不构成原子清空快照。 */
export interface NamespaceCacheCapability extends CacheCapability {
  clear(): Promise<void>
}
