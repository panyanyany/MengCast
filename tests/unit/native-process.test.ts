import { afterEach, expect, it, vi } from 'vitest'
import { runNativeProcess } from '../../src/runtime/native-process'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })
const fatal = new Promise<{ error: unknown }>(() => {})

it('启动期间收到退出信号会取消启动并等待清理，重复信号不重复关闭', async () => {
  let signal!: AbortSignal
  let finish!: () => void
  const close = vi.fn(async () => {})
  const task = runNativeProcess('test', async input => {
    signal = input
    await new Promise<void>(resolve => { finish = resolve })
    return { close, fatal }
  })
  process.emit('SIGTERM'); process.emit('SIGTERM')
  expect(signal.aborted).toBe(true)
  finish(); await task
  expect(close).toHaveBeenCalledTimes(1)
})

it('启动超时发出取消信号并保留原始异常，而非race提前返回', async () => {
  vi.useFakeTimers()
  const original = new Error('cancelled startup')
  const task = runNativeProcess('test', signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(original), { once: true })
  }), { startupTimeoutMs: 10 })
  const failure = expect(task).rejects.toBe(original)
  await vi.advanceTimersByTimeAsync(10)
  await failure
})

it('卡住的处理器到达关闭期限会显式终止，不宣称已排空或释放其数据库', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const terminate = vi.fn()
  let finish!: () => void
  const task = runNativeProcess('test', async () => ({ fatal,
    close: () => new Promise<void>(resolve => { finish = resolve }),
  }), { drainTimeoutMs: 20, terminate })
  await Promise.resolve()
  process.emit('SIGTERM')
  await vi.advanceTimersByTimeAsync(20)
  expect(terminate).toHaveBeenCalledOnce()
  finish(); await task
})

it('宿主主动排空也启动最后期限，不等待fatal在卡住清理后才发出', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const terminate = vi.fn()
  let drain!: () => void
  const draining = new Promise<void>(resolve => { drain = resolve })
  const task = runNativeProcess('test', async () => ({ fatal, draining, close: async () => {} }),
    { drainTimeoutMs: 20, terminate })
  await Promise.resolve()
  drain()
  await vi.advanceTimersByTimeAsync(20)
  expect(terminate).toHaveBeenCalledOnce()
  process.emit('SIGTERM'); await task
})

it('fatal原始异常不被次生关闭错误覆盖，并记录次生堆栈', async () => {
  const primary = new Error('pool failed'), secondary = new Error('cleanup failed')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await expect(runNativeProcess('test', async () => ({ fatal: Promise.resolve({ error: primary }),
    close: async () => { throw secondary },
  }))).rejects.toBe(primary)
  expect(log).toHaveBeenCalledWith('test close failed', secondary)
})
