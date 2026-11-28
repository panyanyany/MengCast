import { expect, it } from 'vitest'
import { staticArtifactPages } from '../../src/shared/static-artifact-pages'
import { staticSecurityHeaders } from '../../src/build/static-csp'
import { parseStaticHeaderManifest } from '../../src/runtime/static-header-manifest'

/** 完整manifest只使用真实配置路径及成熟header生成器。 */
function manifest() {
  return { version: 1, pages: staticArtifactPages().map(page => ({ path: page.path, file: page.file,
    headers: { ...staticSecurityHeaders(['a()'], 'https://api.example', page.privateShell) } })) }
}
it('完整有限manifest保逐页头，拒绝缺页、重复与路径替换', () => {
  const input = manifest()
  expect(parseStaticHeaderManifest(JSON.stringify(input)).size).toBe(input.pages.length)
  expect(() => parseStaticHeaderManifest(JSON.stringify({ ...input, pages: input.pages.slice(1) }))).toThrow('incomplete')
  expect(() => parseStaticHeaderManifest(JSON.stringify({ ...input, pages: [...input.pages, input.pages[0]] }))).toThrow('duplicate')
  input.pages[0]!.file = '../secret'
  expect(() => parseStaticHeaderManifest(JSON.stringify(input))).toThrow('Unexpected')
})
it('恶意header、旧nonce与可索引私壳不能成为可信HTTP配置', () => {
  for (const headers of [{ 'Set-Cookie': 'sid=stolen' }, { 'Permissions-Policy': 'camera=()\r\nX: injected' },
    { 'Content-Security-Policy-Report-Only': "script-src 'nonce-fixed'" }]) {
    const input = manifest()
    Object.assign(input.pages[0]!.headers, headers)
    expect(() => parseStaticHeaderManifest(JSON.stringify(input))).toThrow()
  }
  const input = manifest(), shell = input.pages.find(page => page.path.startsWith('/_shells/'))!
  Object.assign(shell.headers, { 'X-Robots-Tag': 'index' })
  expect(() => parseStaticHeaderManifest(JSON.stringify(input))).toThrow('must not be indexed')
})
