import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StorageCapability } from './contracts'
import type { OutputStorage } from '../generations/output-storage'
import { createOutputProcessing, PermanentOutputError } from '../generations/output-processing'
import { MAX_OUTPUT_BYTES } from '../generations/output-download'
import { createOutputModerator, type OutputModerationConfiguration } from '../output-moderation'
import { getModerationProvider, type ModerationConfiguration } from '../moderation'

/** 本机ffmpeg只读隔离临时视频；固定参数、超时及最大输出限制资源占用。 */
export function createNativeOutputProcessing(storage: StorageCapability, objects: OutputStorage,
  config: ModerationConfiguration & OutputModerationConfiguration, siteUrl: string) {
  const moderate = createOutputModerator(config, {
    async *frames(key, times) {
      const object = await storage.get(key)
      if (!object) throw new Error('Output missing during frame extraction')
      if (object.size > MAX_OUTPUT_BYTES) { await object.body.cancel(); throw new PermanentOutputError('Output exceeds frame extraction limit') }
      const directory = await mkdtemp(join(tmpdir(), 'output-review-'))
      try {
        const path = join(directory, 'video.mp4')
        // 一次审核只下载一次；多帧及提前拒绝共用同一finally清理，不缓存到Redis。
        await writeFile(path, object.body)
        for (const seconds of times) yield await new Promise<Uint8Array>((resolve, reject) => {
          execFile('ffmpeg', ['-hide_banner','-loglevel','error','-ss',String(seconds),'-i',path,
            '-frames:v','1','-vf','scale=768:768:force_original_aspect_ratio=decrease','-f','image2pipe','-vcodec','mjpeg','pipe:1'],
          { encoding: 'buffer', timeout: 30_000, maxBuffer: 4*1024*1024 }, (error, stdout) => {
            if (error) reject(error)
            else if (!stdout.length) reject(new PermanentOutputError('No video frame extracted'))
            else resolve(new Uint8Array(stdout))
          })
        })
      } finally {
        // 临时文件清理故障单独记录，不覆盖抽帧原错，也不把审核通过伪造成拒绝。
        await rm(directory, { recursive: true, force: true }).catch(error => console.error('Output review cleanup failed',error))
      }
    },
    checkImage: bytes => {
      const provider = getModerationProvider(config)
      if (provider.id === 'none') throw new Error('Output review requires an image moderation provider')
      return provider.checkImage({ bytes, contentType: 'image/jpeg' })
    },
  })
  return createOutputProcessing({ objects, templates: storage, moderate, siteUrl })
}
