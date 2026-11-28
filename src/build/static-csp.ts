import { createHash } from 'node:crypto'
import { publicOrigin } from '../shared/urls'
import { PERMISSIONS_POLICY, staticContentSecurityPolicy, staticSiteContentSecurityPolicy } from '../shared/security-policy'

/** 输入仅限HTML解析器提取的inline script text，不在这里用正则解析HTML或执行脚本。 */
export function staticScriptHashes(inlineScriptTexts: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(inlineScriptTexts.map(text => {
    // HTML解析会把CRLF/CR归一为LF；调用方不能用字面实体解码后的JavaScript替代原脚本文本。
    const normalized = text.replace(/\r\n?/g, '\n')
    return `'sha256-${createHash('sha256').update(normalized, 'utf8').digest('base64')}'`
  }))].sort())
}

/** 纯header合同复用默认第三方允许源；保持Report-Only，不改变静态缓存策略。 */
export function staticSecurityHeaders(inlineScriptTexts: readonly string[], apiUrl: string, privateShell = false) {
  return Object.freeze({
    'Content-Security-Policy-Report-Only': staticContentSecurityPolicy(staticScriptHashes(inlineScriptTexts), apiUrl),
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': PERMISSIONS_POLICY,
    ...(privateShell ? { 'X-Robots-Tag': 'noindex, nofollow' } : {}),
  })
}

export { umamiScriptOrigin } from '../shared/security-policy'

/** Assets没有上报端点；沿用逐页hash及Report-Only级别，不发向不存在的后端。 */
export function staticSiteSecurityHeaders(scripts: readonly string[], siteUrl: string, scriptUrl = '') {
  publicOrigin(siteUrl)
  return {
    'Content-Security-Policy-Report-Only': staticSiteContentSecurityPolicy(staticScriptHashes(scripts), scriptUrl),
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': PERMISSIONS_POLICY,
  }
}
