import { afterEach, expect, it, vi } from 'vitest'
import { outputFetch, providerFetch } from '../../src/server/video/http'
import { downloadOutput } from '../../src/server/generations/output-download'
import { singlePollDelay } from '../../src/server/generations/poll-delay'

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

it('短请求和成片使用不同预算，并合并调用方取消信号', async () => {
  const signals: AbortSignal[] = []
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const signal = new AbortController().signal
    Object.defineProperty(signal, 'budget', { value: ms })
    return signal
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    signals.push(init!.signal!); return new Response('ok')
  })
  await providerFetch('https://fixture.invalid')
  await outputFetch('https://fixture.invalid')
  expect(AbortSignal.timeout).toHaveBeenNthCalledWith(1, 30_000)
  expect(AbortSignal.timeout).toHaveBeenNthCalledWith(2, 300_000)
  const caller = new AbortController()
  await outputFetch('https://fixture.invalid', { signal: caller.signal })
  const cause = new Error('caller stopped')
  caller.abort(cause)
  expect(signals[2].reason).toBe(cause)
})

it('正常慢正文超过 API 预算仍完成；下载中断不报告成功', async () => {
  vi.useFakeTimers()
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('deadline')), ms)
    return controller.signal
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason))
      setTimeout(() => { controller.enqueue(new Uint8Array([1])); controller.close() }, 40_000)
    },
  })))
  const putBytes = vi.fn(async () => {})
  const pending = downloadOutput({ putBytes, putStream: vi.fn() }, 'https://fixture.invalid', 'output')
  await vi.advanceTimersByTimeAsync(40_000)
  await expect(pending).resolves.toBe(true)
  expect(putBytes).toHaveBeenCalledOnce()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response(new ReadableStream({
    start(controller) { init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason)) },
  })))
  putBytes.mockClear()
  const interrupted = expect(downloadOutput({ putBytes, putStream: vi.fn() }, 'https://fixture.invalid', 'output')).rejects.toThrow('deadline')
  await vi.advanceTimersByTimeAsync(300_000)
  await interrupted
  expect(putBytes).not.toHaveBeenCalled()
})

it.each([['fal', 20], ['nanoapi', 30], ['yir', 20]] as const)('保持 %s 的既有轮询间隔', (provider, seconds) => {
  expect(singlePollDelay(provider)).toBe(seconds)
})
