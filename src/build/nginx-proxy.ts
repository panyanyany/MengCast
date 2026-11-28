import { site } from '../config/site'
import { publicOrigin } from '../shared/urls'
import { SHARE_PAGE } from '../shared/share-path'

export const NGINX_BUILD_METADATA = 'nginx-build.json'

/** 只生成固定API上游的公开路径，不透传会话或客户端代理地址。 */
export function renderNginxPublicProxy(apiUrl: string): string {
  const api = publicOrigin(apiUrl)
  const host = new URL(api).host.replace(/[\\"$]/g, character => `\\${character}`)
  const invitationOrigin = api.replace(/[\\"$]/g, character => `\\${character}`)
  const key = site.seo.indexNowKey
  if (key && !/^[A-Za-z0-9_-]+$/.test(key)) throw new Error('Invalid IndexNow key')
  const paths = ['/robots.txt', '/sitemap.xml', '/llms.txt', ...(key ? [`/${key}.txt`] : [])]
  const selectors = [`~* "${SHARE_PAGE.source.replaceAll('\\', '\\\\')}"`,
    '~ ^/backend-assets/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_.-]+\\.(?:js|css|woff2|png|svg|webp|avif)$',
    ...paths.map(path => `= ${path}`)]
  const blocks = selectors.map(selector => `location ${selector} {
  if ($request_method !~ ^(GET|HEAD)$) { return 405; }
  proxy_pass http://shrimpreel_api;
  proxy_http_version 1.1;
  proxy_set_header Connection "";
  proxy_set_header Host "${host}";
  proxy_set_header Cookie "";
  proxy_set_header Authorization "";
  proxy_set_header X-Real-IP "";
  proxy_set_header X-Forwarded-For "";
  proxy_set_header CF-Connecting-IP "";
  proxy_hide_header Set-Cookie;
  proxy_redirect off;
  proxy_buffering off;
  proxy_connect_timeout 2s;
  proxy_read_timeout 10s;
  error_page 502 503 504 =503 @shrimpreel_public_unavailable;
}`)
  // NGINX先解码URI；再核原始路径，避免编码字符绕过有限邀请码入口。
  blocks.push(`location ~ "^/i/[A-Za-z0-9_-]{1,64}$" {
  add_header Cache-Control no-store always;
  add_header X-Robots-Tag noindex always;
  if ($request_uri !~ "^/i/[A-Za-z0-9_-]{1,64}(?:[?].*)?$") { return 404; }
  if ($request_method !~ ^(GET|HEAD)$) { return 405; }
  return 302 "${invitationOrigin}$uri";
}`)
  // 无效邀请不能落到站点的通用try_files或静态页面。
  blocks.push('location = /i { add_header Cache-Control no-store always; add_header X-Robots-Tag noindex always; return 404; }')
  blocks.push('location /i/ { add_header Cache-Control no-store always; add_header X-Robots-Tag noindex always; return 404; }')
  blocks.push('location @shrimpreel_public_unavailable { add_header Cache-Control no-store always; return 503; }')
  return '# Generated public forwarding. Requires the fixed shrimpreel_api upstream.\n' + blocks.join('\n\n') + '\n'
}
