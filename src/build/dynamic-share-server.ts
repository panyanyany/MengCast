import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server'
import { createServerEntry } from '@tanstack/react-start/server-entry'
import { SHARE_PAGE } from '../server/shares'

const render = createStartHandler(defaultStreamHandler)

/** 独立真实Start入口仅渲染分享；数据与nonce由同宿主真实数据库reader预先传context。 */
export default createServerEntry({
  fetch(request, options) {
    if (!SHARE_PAGE.test(new URL(request.url).pathname)) return new Response(null, { status: 404 })
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    return render(request, options)
  },
})
