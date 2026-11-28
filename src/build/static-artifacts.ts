import { NGINX_BUILD_METADATA, renderNginxPublicProxy } from './nginx-proxy'
import { renderNginxStatic, renderNginxStaticMaps } from './nginx-static'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import type { Plugin, ViteBuilder } from 'vite'
import { staticArtifactPages } from '../shared/static-artifact-pages'
import { staticSecurityHeaders, staticSiteSecurityHeaders } from './static-csp'
import { writeAssetsHeaders, writeStaticSiteAssets } from './static-site-assets'
import { site } from '../config/site'
import type { PublicBuildConfiguration } from '../shared/public-configuration'
import type { ApplicationMode } from '../config/pages'

type HtmlNode = DefaultTreeAdapterMap['node']
const MANIFEST = 'static-security-headers.json'

/** 只读取解析器的script文本；不执行脚本、不二次解码实体，旧nonce不能成为静态权限。 */
export function inlineScriptTexts(html: string): string[] {
  const scripts: string[] = []
  function visit(node: HtmlNode) {
    if ('tagName' in node && node.tagName === 'script') {
      if (node.attrs.some(attribute => attribute.name === 'nonce')) throw new Error('Static script must not carry a nonce')
      if (!node.attrs.some(attribute => attribute.name === 'src')) {
        scripts.push(node.childNodes.map(child => 'value' in child ? child.value : '').join(''))
      }
    }
    if ('childNodes' in node) for (const child of node.childNodes) visit(child)
    if ('content' in node) visit(node.content)
  }
  visit(parse(html))
  return scripts
}

/** 所有预渲染已完成后一次性扫描，缺页或越界直接失败，不覆盖宿主_headers。 */
export async function collectStaticHeaderEntries(directory: string, publicUrl: string, mode: ApplicationMode = 'full') {
  const root = await realpath(directory), pages = staticArtifactPages(mode)
  const allowed = new Set(pages.map(page => page.file))
  async function inspect(folder: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = resolve(folder, entry.name)
      if (entry.isSymbolicLink()) throw new Error('Static artifact must not be a symlink')
      if (entry.isDirectory()) await inspect(file)
      else if (entry.name.endsWith('.html') && !allowed.has(relative(root, file).split(sep).join('/'))) throw new Error('Unexpected static HTML artifact')
    }
  }
  await inspect(root)
  const entries = []
  for (const page of pages) {
    const file = await realpath(resolve(root, page.file)), inside = relative(root, file)
    if (inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) throw new Error('Static artifact is outside the client directory')
    const scripts = inlineScriptTexts(await readFile(file, 'utf8'))
    entries.push({ path: page.path, file: page.file, inlineScriptCount: scripts.length,
      headers: mode === 'static'
        ? staticSiteSecurityHeaders(scripts, publicUrl, site.analytics.umamiScriptUrl)
        : staticSecurityHeaders(scripts, publicUrl, page.privateShell) })
  }
  return entries
}

/** 完整应用的运行时消费manifest；纯静态Assets只消费_headers，不写此文件。 */
export async function writeStaticHeaderManifest(directory: string, apiUrl: string) {
  const entries = await collectStaticHeaderEntries(directory, apiUrl)
  const root = await realpath(directory)
  const temporary = resolve(root, `.${MANIFEST}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, pages: entries }, null, 2)}\n`, { flag: 'wx' })
    await rename(temporary, resolve(root, MANIFEST))
  } finally {
    await rm(temporary, { force: true })
  }
  return entries
}

/** 在Start同为post的预渲染钩子之后注册；真实构建由父门禁验证调用顺序。 */
export function staticArtifactsPlugin(configuration: { mode: 'static'; siteUrl: string } | ({ mode: 'full' } & PublicBuildConfiguration)) {
  const { mode } = configuration
  const origin = configuration.mode === 'static' ? configuration.siteUrl : configuration.apiUrl
  return {
    name: 'shrimpreel:static-artifact-headers', enforce: 'post',
    buildApp: { order: 'post', async handler(builder: ViteBuilder) {
      const client = builder.environments.client
      if (!client) throw new Error('Static client environment is missing')
      if (configuration.mode === 'static') {
        await writeStaticSiteAssets(client.config.build.outDir, origin)
        const entries = await collectStaticHeaderEntries(client.config.build.outDir, origin, mode)
        await writeAssetsHeaders(client.config.build.outDir, entries)
        return
      }
      const metadataFile = resolve(client.config.build.outDir, '..', NGINX_BUILD_METADATA)
      // 旧元数据不能继续为本轮写到一半的片段背书。
      await rm(metadataFile, { force: true })
      const entries = await writeStaticHeaderManifest(client.config.build.outDir, origin)
      // NGINX配置在client外，不能当公开资产暴露。
      await writeFile(resolve(client.config.build.outDir, '..', 'nginx-static.conf'), renderNginxStatic(entries))
      await writeFile(resolve(client.config.build.outDir, '..', 'nginx-static-maps.conf'), renderNginxStaticMaps())
      await writeFile(resolve(client.config.build.outDir, '..', 'nginx-public-proxy.conf'), renderNginxPublicProxy(origin))
      const { target, siteUrl, apiUrl } = configuration
      await writeFile(metadataFile, JSON.stringify({ target, siteUrl, apiUrl }) + '\n')
    } },
  } satisfies Plugin
}
