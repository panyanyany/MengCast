import type { FullConfig } from '@playwright/test'
import { defaultStyle, site } from '../../src/config/site'

// mock 生成会直接复用 R2 里的模板源视频；没 seed 时尽早给出明确提示
export default async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0]!.use.baseURL!
  const response = await fetch(`${baseURL}/media/templates/${defaultStyle.sources[site.durations[0]!.id]}`, { method: 'HEAD' })
  if (!response.ok) {
    throw new Error(`模板视频不可用（HTTP ${response.status}），请先运行 pnpm seed:local`)
  }
}
