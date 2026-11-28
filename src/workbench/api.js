import { t } from './language.js'

export const get = id => document.getElementById(id)

export class RequestFailure extends Error {
  constructor(message, statusCode, code) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

/** 保留正在播放的对象，只有切换素材时才重置播放器。 */
export function showMedia(element, path) {
  if (path && element.getAttribute('src') !== path) element.src = path
  if (!path && element.hasAttribute('src')) {
    element.removeAttribute('src')
    if (element instanceof HTMLMediaElement) element.load()
  }
  element.hidden = !path
}

/** 构造工作台共享接口客户端，统一处理 401 登录跳转与媒体路径。 */
export function createStudioClient({ language, draftId, episodeEndpoint }) {
  const media = id => id === 'cat.jpg' || id === 'dog.jpg' ? '/ui/' + id : '/api/media/' + encodeURIComponent(id)
  const episodeMedia = id => draftId && id !== 'cat.jpg' && id !== 'dog.jpg'
    ? episodeEndpoint + '/media/' + encodeURIComponent(id)
    : media(id)

  async function request(path, options) {
    const response = await fetch(path, options)
    const payload = await response.json().catch(() => ({}))
    if (response.status === 401 && payload.code === 'authentication-required') {
      const query = new URLSearchParams({ lang: language })
      if (draftId) query.set('next', '/episodes/' + draftId)
      location.replace('/login?' + query)
    }
    if (!response.ok) throw new RequestFailure(
      payload.error || (response.status === 413 ? t('请求超过大小限制。', 'Request exceeds the size limit.') : t('请求失败，请重试。', 'Request failed. Try again.')),
      response.status,
      payload.code,
    )
    return payload
  }

  return { request, media, episodeMedia }
}
