import type { VideoJobMessage } from './queue'

export type DatabaseValue = string | number | boolean | null | Uint8Array

export interface DatabaseCapability {
  query<T>(sql: string, parameters?: readonly DatabaseValue[]): Promise<T[]>
  execute(sql: string, parameters?: readonly DatabaseValue[]): Promise<{ changes: number }>
}

export interface StoredObject {
  body: ReadableStream<Uint8Array>
  size: number
  contentType: string | null
}

export interface StorageCapability {
  get(key: string): Promise<StoredObject | null>
  put(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface CacheCapability {
  get(key: string): Promise<string | null>
  put(key: string, value: string, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
}

export interface QueueCapability {
  enqueue(message: VideoJobMessage, delaySeconds?: number): Promise<void>
}

export interface RateLimitCapability {
  limit(key: string): Promise<{ success: boolean }>
}

