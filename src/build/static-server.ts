import { isPrivateShellRenderRequest } from '../shared/private-shells'
import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server'
import { createServerEntry } from '@tanstack/react-start/server-entry'
import { isStaticPublicPath } from './static-pages'
import { applicationMode } from '../lib/application-mode'
import { renderStaticPage } from './static-render'

// 默认静态开发也经过本入口；仅生产构建预渲染要求组件零错误。
const render = createStartHandler(import.meta.env.PROD ? renderStaticPage : defaultStreamHandler)

/** 静态构建及默认静态开发的 Node SSR 入口，不导入 Workers server/API。 */
export default createServerEntry({
  fetch(request, options) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    const mode = applicationMode()
    if (!isStaticPublicPath(new URL(request.url).pathname, mode) && !(mode === 'full' && isPrivateShellRenderRequest(request))) return new Response(null, { status: 404 })
    // options原样交Start；构建没有请求nonce，不制造固定nonce冒请求级CSP。
    return render(request, options)
  },
})
