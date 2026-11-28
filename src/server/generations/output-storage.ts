/** 媒体改写只需要固定版本读取和条件覆盖，不扩大普通对象存储接口。 */
export interface OutputObject { size: number; etag: string; body: ReadableStream<Uint8Array> }
export interface OutputStorage {
  head(key: string): Promise<{ size: number; etag: string } | null>
  read(key: string, etag: string, range?: { offset: number; length: number }): Promise<OutputObject | null>
  replace(key: string, etag: string, body: ReadableStream<Uint8Array>, length: number): Promise<boolean>
}
