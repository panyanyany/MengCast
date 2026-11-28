import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ShareView } from '../server/shares'
import type { ShareRendererDependencies } from '../server/share-renderer'

interface BuiltShareEntry {
  default: { fetch(request: Request, options: { context: { share: ShareView; nonce: string } }): Promise<Response> }
}
// 只加载明确本地编译产物；不能导入源码Start或建立额外数据库连接。
const importBuilt = (url: string): Promise<BuiltShareEntry> => import(/* @vite-ignore */ url)

/** API和网站宿主复用真实Start产物，分享资格由宿主拥有的原生查询提供。 */
export async function loadBuiltShareRenderer(directory: string, readShare: ShareRendererDependencies['readShare']): Promise<ShareRendererDependencies> {
  const entry = await importBuilt(pathToFileURL(resolve(directory, 'server/dynamic-share-server.js')).href)
  if (typeof entry.default?.fetch !== 'function') throw new Error('Invalid built share entry')
  return { readShare, render: (request, context) => entry.default.fetch(request, { context }) }
}
