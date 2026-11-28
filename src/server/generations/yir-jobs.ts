import type { MediaSigningConfiguration } from '../media-signatures'
import { createYirProvider } from '../video/yir'
import { createYirFilesProvider } from '../video/yir-files'
import { createYirSceneProvider } from '../video/yir-scene'
import { createYirVideoProvider } from '../video/yir-video'
import { createYirSceneInitialSubmission, type YirSceneInitialDependencies } from './yir-scene-initial-submission'
import { advanceYirScene, type YirSceneDependencies } from './yir-scene-coordinator'
import type { VideoSubmissionDependencies } from './video-submission-service'
import type { VideoSubmissionStore } from './video-submission-store'
import { pollYirVideo, type YirVideoPollDependencies } from './yir-video-poll'

/** 业务阶段与服务商协议共用；D1/PG只装配存储、对象写入和队列。 */
export function createYirJobs(options: {
  config: MediaSigningConfiguration
  yirKey: string
  transport?: typeof fetch
  initial: Omit<YirSceneInitialDependencies, 'config' | 'yirKey' | 'transport'>
  scene: Omit<YirSceneDependencies, 'scene' | 'provider' | 'video'>
  video: Omit<VideoSubmissionDependencies, 'provider' | 'store'> & { store: VideoSubmissionStore }
  completion: Omit<YirVideoPollDependencies, 'provider' | 'video'>
}) {
  const config = { ...options.config, YIR_API_KEY: options.yirKey }
  const provider = createYirProvider(config, options.transport), files = createYirFilesProvider(config, options.transport)
  const submit = createYirSceneInitialSubmission({ ...options.initial, config: options.config,
    yirKey: options.yirKey, transport: options.transport })
  const scene: YirSceneDependencies = { ...options.scene, scene: createYirSceneProvider(config, options.transport),
    provider: files, video: { ...options.video, provider: { files, executePreparedVideo: provider.executePreparedVideo } } }
  return { submit, async poll(id: string) {
    if ((await options.video.store.readVideo(id))?.phase === 'accepted') return pollYirVideo({ ...options.completion,
      video: options.video.store, provider: createYirVideoProvider(config, options.transport) }, id)
    return advanceYirScene(scene, id)
  } }
}
