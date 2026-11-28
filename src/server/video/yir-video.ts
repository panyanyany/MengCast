import { providerFetch } from './http'
import { createYirJobReader } from './yir-job-read'

/** video专用只读status，不导出submit/scene/Files，不可能隐式进入paid-next。 */
export function createYirVideoProvider(config: { YIR_API_KEY?: string }, transport: typeof fetch = providerFetch) {
  const reader = createYirJobReader(config, 'video', transport)
  return { status: reader.status }
}
