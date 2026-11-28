import { createStaticHandler } from './static-handler'
import { createBackendAssetHandler } from './backend-assets'
import { createWebsiteRouter, type ShareMode } from './website-router'

/** Node入口只组装磁盘读取；有限路由策略与其它宿主共用。 */
export async function createWebsiteApplication(input: {
  frontendDirectory: string; dynamicClientDirectory: string; production: boolean; share: ShareMode
}) {
  const staticPage = await createStaticHandler(input.frontendDirectory, { developmentCheckout: !input.production })
  const assets = await createBackendAssetHandler(input.dynamicClientDirectory)
  return createWebsiteRouter({ ...input, staticPage, assets })
}
