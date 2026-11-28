import { afterEach, expect, it, vi } from 'vitest'
import { captureSharePoster } from '../../src/lib/share-poster'

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })
/** DOM边界只模拟解码失败，核对请求凭据及失败后释放资源。 */
function videoFailure() {
  vi.useFakeTimers()
  const target = new EventTarget(), load = vi.fn(), removeAttribute = vi.fn()
  let credentials: string | undefined
  const video = Object.assign(target, { crossOrigin: undefined as string | undefined, load, removeAttribute })
  Object.defineProperty(video, 'src', { set() {
    credentials = video.crossOrigin
    void Promise.resolve().then(() => target.dispatchEvent(new Event('error')))
  } })
  vi.stubGlobal('document', { createElement: () => video })
  return { load, removeAttribute, credentials: () => credentials }
}

it('截帧视频在发出请求时携带跨域会话，解码失败仍释放媒体', async () => {
  const fixture = videoFailure()
  expect(await captureSharePoster('https://api.example/api/generations/id/video', 'AI')).toBeNull()
  expect(fixture.credentials()).toBe('use-credentials')
  expect(fixture.removeAttribute).toHaveBeenCalledExactlyOnceWith('src')
  expect(fixture.load).toHaveBeenCalledTimes(1)
})

it('媒体失败后取消超时计时器，不把失效请求留到八秒后', async () => {
  videoFailure()
  expect(await captureSharePoster('https://api.example/api/generations/id/video', 'AI')).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})
