import { privateShellRoutes } from '../shared/private-shells'
import { parseStaticHeaderManifest, type StaticHeaderPage } from '../runtime/static-header-manifest'

/** NGINX双引号参数只接受单行文本，禁止header被解释成变量或配置。 */
function quote(value: string) {
  if (/[\r\n]/.test(value)) throw new Error('Invalid NGINX static value')
  return `"${value.replace(/[\\"$]/g, character => `\\${character}`)}"`
}

/** 从已验证的页面清单生成server内include；不生成通用SPA回退或磁盘根。 */
export function renderNginxStatic(entries: readonly StaticHeaderPage[]): string {
  const pages = parseStaticHeaderManifest(JSON.stringify({ version: 1, pages: entries })), blocks: string[] = []
  function location(selector: string, page: StaticHeaderPage, privatePage: boolean) {
    const headers = { ...page.headers, 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': privatePage ? 'private, no-store' : 'no-cache' }
    const checkout = /\/checkout\/success$/.test(page.path) || selector.includes('/checkout/success')
    const sanitize = checkout ? '  if ($args !~ "^(?:order(?:=[^&]*)?(?:&|$))*$") { add_header Referrer-Policy no-referrer always; add_header Cache-Control no-store always; return 302 "$uri$checkout_order_query"; }\n' : ''
    blocks.push(`location ${selector} {\n${sanitize}  default_type text/html;\n  if ($request_method !~ ^(GET|HEAD)$) { return 405; }\n  try_files /${page.file} =404;\n`
      + Object.entries(headers).map(([name, value]) => `  add_header ${name} ${quote(value)} always;`).join('\n') + '\n}')
  }
  for (const page of pages.values()) {
    if (page.path.startsWith('/_shells/')) continue
    location(`= ${page.path}`, page, false)
    if (page.path !== '/') blocks.push(`location = ${page.path}/ { return 301 ${page.path}$is_args$args; }`)
  }
  for (const route of privateShellRoutes()) {
    const page = pages.get(route.shell)
    if (!page) throw new Error('Missing NGINX private shell')
    location('path' in route ? `= ${route.path}` : `~ ${route.pattern}`, page, true)
    if (!('path' in route)) blocks.push(`location ~ ${route.pattern.replace(/\$$/, '/$')} { rewrite ^(.+)/$ $1 permanent; }`)
    if ('path' in route) blocks.push(`location = ${route.path}/ { return 301 ${route.path}$is_args$args; }`)
  }
  blocks.push('location ^~ /_shells/ { return 404; }')
  return '# Generated static page locations. Include inside the website server.\n' + blocks.join('\n\n') + '\n'
}

/** map放在http层；location内仅用return条件，避免if创建隐式文件location。 */
export function renderNginxStaticMaps() {
  return 'map $arg_order $checkout_order_query { "" ""; default "?order=$arg_order"; }\n'
}
