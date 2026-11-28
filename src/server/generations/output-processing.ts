import { findStyle, site } from '#/config/site'
import { muxMusic } from '#/lib/music-mux'
import { buildXmpBox, buildXmpPacket, inspectForXmp } from '#/lib/xmp'
import { videoModelName } from '../video/model-name'
import type { GenerationRow } from '../domain/rows'
import type { StorageCapability } from '../platform/contracts'
import type { OutputStorage } from './output-storage'
import type { ModerationVerdict } from '../moderation'
import { MAX_BUFFERED_OUTPUT_BYTES } from './output-download'

export type PrepareOutput = (row: GenerationRow, key: string) => Promise<ModerationVerdict>
/** 已识别的永久媒体错误交给现有失败退款；未知故障保留堆栈并沿队列重试。 */
export class PermanentOutputError extends Error {}
/** 并发版本改变不能写入旧流，也不能继续将未证明处理完成的对象标记成功。 */
function changed(): never { throw new Error('Output changed during post-processing') }
/** 所有完成路径共用音乐、审核、标记顺序；数据库完成资格仍由原store核验。 */
export function createOutputProcessing(deps: {
  objects: OutputStorage; templates: Pick<StorageCapability, 'get'>
  moderate(row: GenerationRow, key: string): Promise<ModerationVerdict>
  siteUrl: string
}): PrepareOutput {
  return async (row, key) => {
    const music = findStyle(row.template_id)?.music?.[row.duration_id]
    if (music) await applyMusic(deps, row, key, music)
    const verdict = await deps.moderate(row, key)
    if (!verdict.allowed || !site.aiMetadata.enabled) return verdict
    const head = await deps.objects.head(key)
    if (!head) throw new Error('Output missing before AI metadata')
    const inspection = await inspectForXmp(async (offset, length) => {
      const object = await deps.objects.read(key, head.etag, { offset, length })
      if (!object) changed()
      return new Uint8Array(await new Response(object.body).arrayBuffer())
    }, head.size)
    if (inspection.kind === 'has_xmp') return verdict
    if (inspection.kind === 'unsupported') throw new PermanentOutputError(`Unsupported MP4 metadata structure: ${inspection.reason}`)
    const source = await deps.objects.read(key, head.etag)
    if (!source) changed()
    const box = buildXmpBox(buildXmpPacket({ generationId: row.id, brand: site.brandName,
      model: videoModelName(row.provider), provider: row.provider, createdAt: row.created_at,
      verifyUrl: new URL(`/verify?id=${encodeURIComponent(row.id)}`, deps.siteUrl).href }))
    const reader = source.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = await reader.read()
        if (!part.done) controller.enqueue(part.value)
        else { controller.enqueue(box); controller.close(); reader.releaseLock() }
      },
      cancel: reason => reader.cancel(reason),
    })
    if (!await deps.objects.replace(key, head.etag, body, head.size + box.byteLength)) changed()
    return verdict
  }
}

// 合计输入16MiB，为混流输出、fast-start重排和媒体库留出数倍空间；不能分别放行48MiB。
export const MAX_MUSIC_INPUT_BYTES = 16 * 1024 * 1024

/** 先按总输入预算决策；超限只跳过配乐，原片仍继续审核。 */
async function applyMusic(deps: { objects: OutputStorage; templates: Pick<StorageCapability, 'get'> },
  row: GenerationRow, key: string, music: string) {
  const head = await deps.objects.head(key)
  if (!head) throw new Error('Output missing before music processing')
  const skipped = () => console.warn('output music skipped', { generationId: row.id, reason: 'too_large' })
  if (head.size > MAX_MUSIC_INPUT_BYTES) { skipped(); return }
  const track = await deps.templates.get(`templates/${music}`)
  if (!track) throw new PermanentOutputError('Missing style music')
  if (track.size > MAX_BUFFERED_OUTPUT_BYTES) {
    await track.body.cancel()
    throw new PermanentOutputError('Style music exceeds buffering budget')
  }
  if (head.size + track.size > MAX_MUSIC_INPUT_BYTES) {
    await track.body.cancel()
    skipped()
    return
  }
  const source = await deps.objects.read(key, head.etag)
  if (!source) { await track.body.cancel(); changed() }
  const video = new Uint8Array(await new Response(source.body).arrayBuffer())
  const audio = new Uint8Array(await new Response(track.body).arrayBuffer())
  const mixed = await muxMusic(video, audio).catch(cause => { throw new PermanentOutputError('Music mux failed', { cause }) })
  if (mixed.byteLength > MAX_BUFFERED_OUTPUT_BYTES) throw new PermanentOutputError('Mixed output exceeds buffering budget')
  // 直接运输库返回的字节，不再复制Uint8Array及Blob；R2长度桥由宿主提供。
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(mixed); controller.close() } })
  if (!await deps.objects.replace(key, head.etag, body, mixed.byteLength)) changed()
}
