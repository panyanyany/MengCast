import type { DatabaseCapability, DatabaseValue } from '../contracts'

/** 普通读写沿用平台契约；单行读取缺失时明确返回 null。 */
export interface RuntimeDatabase extends DatabaseCapability {
  first<T>(sql: string, parameters?: readonly DatabaseValue[]): Promise<T | null>
}
