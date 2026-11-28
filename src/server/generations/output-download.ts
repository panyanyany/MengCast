import { outputFetch } from '../video/http'
import type { StorageCapability } from '../platform/contracts'

/** 有长正文保留原流；无长小正文保留已知长度bytes，不丢R2写入要求。 */
export interface OutputWriter {
  putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void>
  putBytes(key: string, bytes: Uint8Array): Promise<void>
}

/** VPS成熟S3能力已支持流；缓冲bytes仅转换运输形态，不再次聚合。 */
export function outputWriterFromStorage(storage: Pick<StorageCapability, 'put'>): OutputWriter {
  return {
    putStream: (key, body) => storage.put(key, body, 'video/mp4'),
    putBytes: (key, bytes) => storage.put(key, new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); controller.close() },
    }), 'video/mp4'),
  }
}

// 成片大小上限：带 Content-Length 时直接流式写入 R2，不占 Worker 内存；没带时只能边读边缓存，上限更低（Worker 内存 128 MB）
export const MAX_OUTPUT_BYTES = 100 * 1024 * 1024
export const MAX_BUFFERED_OUTPUT_BYTES = 48 * 1024 * 1024

/** 下载沿原100/48MiB规则选择运输；未知错误原样交给消费者。 */
export async function downloadOutput(
  writer: OutputWriter,
  url: string,
  key: string,
  limits = { streamed: MAX_OUTPUT_BYTES, buffered: MAX_BUFFERED_OUTPUT_BYTES },
  transport: typeof fetch = outputFetch,
) {
  const response = await transport(url)
  if (!response.ok) throw new Error(`download output failed: HTTP ${response.status}`)
  // 协议补强：缺失正文不能因声明长度存在而被存成空成片。
  if (!response.body) throw new Error('download output failed: empty body')
  const header = response.headers.get('content-length')
  const declared = header === null ? NaN : Number(header)
  if (Number.isSafeInteger(declared) && declared > 0) {
    if (declared > limits.streamed) {
      await response.body.cancel()
      return false
    }
    // 运行时保证响应体和 Content-Length 一致，R2 也只接受长度已知的流
    await writer.putStream(key, response.body)
    return true
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limits.buffered) {
      await reader.cancel()
      return false
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  await writer.putBytes(key, bytes)
  return true
}
