import { createOutputProcessing } from '../generations/output-processing'
import { createOutputModerator } from '../output-moderation'
import { getModerationProvider } from '../moderation'
import { createR2OutputStorage } from './cloudflare-output-storage'
import { createCloudflareStorage } from './cloudflare-storage'

/** 平台抽帧绑定只在frames模式使用，缺失即报错，不静默关闭审核。 */
export function createWorkersOutputProcessing(env: Env) {
  const moderate = createOutputModerator(env, {
    async *frames(key, times) {
      if (!env.MEDIA_TRANSFORM) throw new Error('OUTPUT_MODERATION=frames requires MEDIA_TRANSFORM')
      for (const seconds of times) {
        const object = await env.MEDIA.get(key)
        if (!object) throw new Error('Output missing during frame extraction')
        const response = await env.MEDIA_TRANSFORM.input(object.body)
          .transform({ width: 768, height: 768, fit: 'scale-down' })
          .output({ mode: 'frame', time: `${seconds}s`, format: 'jpg' }).response()
        if (!response.ok) throw new Error(`Frame extraction failed: HTTP ${response.status}`)
        yield new Uint8Array(await response.arrayBuffer())
      }
    },
    checkImage: bytes => {
      const provider = getModerationProvider(env)
      if (provider.id === 'none') throw new Error('Output review requires an image moderation provider')
      return provider.checkImage({ bytes, contentType: 'image/jpeg' })
    },
  })
  return createOutputProcessing({ objects: createR2OutputStorage(env.MEDIA), templates: createCloudflareStorage(env.MEDIA), moderate, siteUrl: env.SITE_URL })
}
