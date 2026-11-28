import { createProviderInitialSubmission, type SingleInitialDependencies } from './single-initial-submission'
import { createYirProvider } from '../video/yir'

export type YirSceneInitialDependencies = Omit<SingleInitialDependencies, 'provider' | 'providerId'> & {
  yirKey: string
  transport?: typeof fetch
}
/** 场景入口显式固定Yir，重投仍由首次持久计划决定，不读取新的风格配置。 */
export function createYirSceneInitialSubmission(deps: YirSceneInitialDependencies) {
  return createProviderInitialSubmission({ ...deps, providerId: 'yir',
    provider: createYirProvider({ ...deps.config, YIR_API_KEY: deps.yirKey }, deps.transport) }, 'scene')
}
