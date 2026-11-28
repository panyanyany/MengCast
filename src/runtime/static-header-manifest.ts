import { staticArtifactPages } from '../shared/static-artifact-pages'

const HEADER_NAMES = new Set(['Content-Security-Policy-Report-Only', 'X-Content-Type-Options', 'Permissions-Policy', 'X-Robots-Tag'])
export interface StaticHeaderPage { path: string; file: string; headers: Record<string, string> }

/** 只接受构建声明的完整页面与固定header；不执行manifest中的路径或任意header。 */
export function parseStaticHeaderManifest(text: string): ReadonlyMap<string, StaticHeaderPage> {
  const input: unknown = JSON.parse(text)
  if (!input || typeof input !== 'object' || !('version' in input) || input.version !== 1 || !('pages' in input) || !Array.isArray(input.pages)) throw new Error('Invalid static header manifest')
  const expected = staticArtifactPages('full'), result = new Map<string, StaticHeaderPage>()
  for (const entry of input.pages) {
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || typeof entry.file !== 'string'
      || !entry.headers || typeof entry.headers !== 'object' || Array.isArray(entry.headers)) throw new Error('Invalid static header page')
    const page = expected.find(page => page.path === entry.path && page.file === entry.file)
    if (!page || result.has(entry.path)) throw new Error('Unexpected or duplicate static header page')
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(entry.headers)) {
      if (!HEADER_NAMES.has(name) || typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error('Invalid static response header')
      headers[name] = value
    }
    if (!headers['Content-Security-Policy-Report-Only'] || headers['Content-Security-Policy-Report-Only'].includes('nonce-')
      || headers['X-Content-Type-Options'] !== 'nosniff' || !headers['Permissions-Policy']) throw new Error('Incomplete static security headers')
    if (page.privateShell && headers['X-Robots-Tag'] !== 'noindex, nofollow') throw new Error('Private shell must not be indexed')
    result.set(entry.path, { path: entry.path, file: entry.file, headers })
  }
  if (result.size !== expected.length) throw new Error('Static header manifest is incomplete')
  return result
}
