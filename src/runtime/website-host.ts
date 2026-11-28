import { resolve } from 'node:path'
import { loadBuiltShareRenderer } from './built-share'
import type { ShareView } from '../server/shares'
import { createWebsiteApplication } from './website-application'
import { openNativeHttp } from './native-http'
import { createNativeRequestMetadata } from './native-request-metadata'

/** 网站只拥有本监听；分享资格与数据库生命周期由宿主显式提供。 */
export async function openWebsiteHost(input: {
  host: '127.0.0.1' | '::1'; port: number
  frontendDirectory: string; dynamicDirectory: string; production: boolean
  readShare(id: string): Promise<ShareView>
  closeTimeoutMs?: number
  onError(error: unknown): void
}) {
  if (input.host !== '127.0.0.1' && input.host !== '::1') throw new Error('Website requires loopback listener')
  const website = await createWebsiteApplication({ frontendDirectory: input.frontendDirectory,
    dynamicClientDirectory: resolve(input.dynamicDirectory, 'client'), production: input.production,
    share: { kind: 'render', dependencies: await loadBuiltShareRenderer(input.dynamicDirectory, input.readShare) },
  })
  return openNativeHttp({ host: input.host, port: input.port, closeTimeoutMs: input.closeTimeoutMs,
    metadata: createNativeRequestMetadata(), handle: website, onError: input.onError })
}
