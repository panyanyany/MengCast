import { runMediaGcPage } from '../media-gc'
import type { MediaGcPrefix } from '../media-gc-store'
import { createCloudflareStorage } from './cloudflare-storage'
import { createD1MediaGcStore } from './database/d1-media-gc-store'

/** 默认Workers每轮各扫一页；一个前缀失败仍执行另一前缀，原异常保留在聚合错误中。 */
export async function runCloudflareMediaGc(env: Pick<Env, 'DB' | 'MEDIA'>) {
  const deps = { store: createD1MediaGcStore(env.DB), storage: createCloudflareStorage(env.MEDIA) }
  const failures: unknown[] = []
  const prefixes: MediaGcPrefix[] = ['uploads/', 'outputs/']
  for (const prefix of prefixes) {
    try {
      await runMediaGcPage(deps, prefix)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Workers media GC failed')
}
