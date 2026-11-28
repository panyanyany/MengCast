import { LOCALES, localePath } from '../config/site'

const SHELL_HEADER = 'X-TSS_SHELL'
const ADMIN_PAGES = ['', 'users', 'orders', 'reports', 'redeem-codes', 'referrals', 'settings', 'generations', 'takedowns', 'messages', 'events', 'emails', 'audit']

/** 后台单独生成不含新 Google tag 的壳，不能复用会直接加载该标签的 dashboard HTML。 */
export function privateShellPages() {
  return [...LOCALES.map(locale => ({ path: localePath(locale, '/dashboard'), output: `private-${locale}` })),
    { path: '/admin', output: 'admin' },
  ].map(({ path, output }) => ({
    path,
    prerender: { outputPath: `/_shells/${output}.html`, autoSubfolderIndex: false,
      crawlLinks: false, headers: { [SHELL_HEADER]: 'true' } },
    sitemap: { exclude: true },
  }))
}

/** 仅内部prerender请求允许进入私人壳；生产静态路径映射由独立明确宿主配置持有。 */
export function isPrivateShellRenderRequest(request: Request): boolean {
  const pathname = new URL(request.url).pathname.replace(/\/$/, '')
  return request.headers.get(SHELL_HEADER) === 'true' && privateShellPages().some(page => page.path === pathname)
}

export type PrivateShellRoute = { path: string; shell: string } | { pattern: string; shell: string }

/** 私壳路径只有一份声明，内存路由与NGINX使用相同精确路径和正则。 */
export function privateShellRoutes(developmentCheckout = false): PrivateShellRoute[] {
  const adminShell = '/_shells/admin.html'
  const routes: PrivateShellRoute[] = ADMIN_PAGES.map(page => ({ path: `/admin${page ? `/${page}` : ''}`, shell: adminShell }))
  routes.push({ pattern: '^/admin/(?:users|orders)/[^/%]+$', shell: adminShell })
  for (const locale of LOCALES) {
    const dashboard = localePath(locale, '/dashboard'), shell = `/_shells/private-${locale}.html`
    for (const path of [dashboard, `${dashboard}/billing`, `${dashboard}/settings`, localePath(locale, '/checkout/success')]) routes.push({ path, shell })
    // 开发收银台只在宿主明确授权时复用私壳，不进入公开预渲染或默认NGINX配置。
    if (developmentCheckout) routes.push({ path: localePath(locale, '/checkout/mock'), shell })
    routes.push({ pattern: `^${dashboard}/orders/[^/%]+$`, shell })
  }
  return routes
}

/** 只匹配真实注册私人路径；未知、share、API与错误locale不能回壳200；开发结账默认关闭。 */
export function privateShellFor(pathname: string, developmentCheckout = false): string | null {
  if (!pathname.startsWith('/') || /[?#\\\s]/.test(pathname) || /%(?:2f|5c|2e)/i.test(pathname)) return null
  if (pathname.split('/').some(part => part === '.' || part === '..')) return null
  const clean = pathname === '/' ? pathname : pathname.replace(/\/$/, '')
  return privateShellRoutes(developmentCheckout).find(route => 'path' in route ? route.path === clean : new RegExp(route.pattern).test(clean))?.shell ?? null
}
