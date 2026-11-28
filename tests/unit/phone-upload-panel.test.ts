import { afterEach, describe, expect, it, vi } from 'vitest'

// 只替换React宿主，执行真实面板的轮询和交付副作用；不启动浏览器。
const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0,
  effects: [] as Array<() => void | (() => void)>, ref: { current: {} as Record<string, unknown> } }))
vi.mock('react', () => ({
  useState: () => {
    const index = hooks.cursor++
    return [hooks.values[index], (value: unknown) => { hooks.values[index] = value }]
  },
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) },
  useRef: () => hooks.ref,
}))
vi.mock('#/lib/public-configuration', () => ({ publicApiRequest: (path: string) => ({ url: path, credentials: 'same-origin' }) }))
vi.mock('#/lib/i18n', () => ({ useContent: () => ({ generator: { phoneExpiresIn: (value: string) => value } }), useLocalePath: () => (path: string) => path }))
vi.mock('#/components/QrCode', () => ({ QrCode: () => null }))
import { PhoneUploadPanel } from '#/components/PhoneUploadPanel'

function render(paused: boolean, onPhoto = vi.fn(), onClose = vi.fn()) {
  hooks.cursor = 0
  hooks.effects = []
  PhoneUploadPanel({ paused, onPhoto, onClose })
  return hooks.effects
}
function setup() {
  vi.useFakeTimers()
  vi.stubGlobal('location', { origin: 'https://example.test' })
  hooks.values = [{ token: 'test', expiresAt: Date.now() + 600_000 }, 0, false, null, Date.now(), null]
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('手机照片与生成忙碌状态', () => {
  it('忙碌时不发领取请求，空闲后继续轮询', async () => {
    setup()
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const stop = render(true)[2]!()
    try {
      await vi.advanceTimersByTimeAsync(2000)
      expect(fetch).not.toHaveBeenCalled()
      render(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(fetch).toHaveBeenCalledOnce()
    } finally { stop?.() }
  })

  it('请求在途时开始生成，取回的照片保留到空闲后交付', async () => {
    setup()
    let resolve!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(yes => { resolve = yes })))
    const onPhoto = vi.fn(), onClose = vi.fn()
    const stop = render(false, onPhoto, onClose)[2]!()
    try {
      await vi.advanceTimersByTimeAsync(2000)
      render(true, onPhoto, onClose)
      const response = new Response()
      vi.spyOn(response, 'blob').mockResolvedValue(new Blob(['photo'], { type: 'image/jpeg' }))
      resolve(response)
      await vi.advanceTimersByTimeAsync(0)
      expect(hooks.values[5]).toBeInstanceOf(File)
      render(true, onPhoto, onClose)[0]!()
      expect(onPhoto).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      render(false, onPhoto, onClose)[0]!()
      expect(onPhoto).toHaveBeenCalledWith(hooks.values[5])
      expect(onClose).toHaveBeenCalledOnce()
    } finally { stop?.() }
  })
})
