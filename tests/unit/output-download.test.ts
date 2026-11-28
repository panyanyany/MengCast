import { downloadOutput, outputWriterFromStorage } from '#/server/generations/output-download'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { storeOutputFromUrl } from '#/server/jobs'

const LIMITS = { streamed: 1000, buffered: 100 }

afterEach(() => {
  vi.restoreAllMocks()
})

// R2 外壳：记录写入的字节数；流式写入时真的把流读完
function media() {
  const puts: Array<{ key: string; size: number; streamed: boolean }> = []
  const bucket = {
    async put(key: string, value: ReadableStream | Uint8Array) {
      if (value instanceof ReadableStream) {
        const size = (await new Response(value).arrayBuffer()).byteLength
        puts.push({ key, size, streamed: true })
      } else {
        puts.push({ key, size: value.byteLength, streamed: false })
      }
    },
  }
  return { puts, env: { MEDIA: bucket } as unknown as Env }
}

// 分块的响应体，记录被读了多少块，用来确认超限后没有继续读
function chunkedBody(chunks: number, chunkSize: number) {
  let sent = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === chunks) return controller.close()
      sent += 1
      controller.enqueue(new Uint8Array(chunkSize))
    },
  })
  return { body, sent: () => sent }
}

function serve(body: BodyInit | null, headers: Record<string, string> = {}, status = 200) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status, headers }))
}

describe('storeOutputFromUrl：成片下载大小上限', () => {
  it('带 Content-Length 且未超限：直接把响应流写进 R2', async () => {
    const { env, puts } = media()
    serve(new Uint8Array(800), { 'content-length': '800' })
    expect(await storeOutputFromUrl(env, 'https://cdn.example/v.mp4', 'outputs/u/g.mp4', LIMITS)).toBe(true)
    expect(puts).toEqual([{ key: 'outputs/u/g.mp4', size: 800, streamed: true }])
  })

  it('Content-Length 超过上限：不读响应体、不写 R2', async () => {
    const { env, puts } = media()
    const stream = chunkedBody(50, 100)
    serve(stream.body, { 'content-length': '5000' })
    expect(await storeOutputFromUrl(env, 'https://cdn.example/v.mp4', 'k', LIMITS)).toBe(false)
    expect(puts).toEqual([])
    expect(stream.sent()).toBeLessThanOrEqual(1)
  })

  it('没有 Content-Length：边读边计数，超过缓存上限就停止读取', async () => {
    const { env, puts } = media()
    const stream = chunkedBody(50, 30)
    serve(stream.body)
    expect(await storeOutputFromUrl(env, 'https://cdn.example/v.mp4', 'k', LIMITS)).toBe(false)
    expect(puts).toEqual([])
    expect(stream.sent()).toBeLessThan(10)
  })

  it('没有 Content-Length 且在缓存上限内：拼好后写入', async () => {
    const { env, puts } = media()
    serve(chunkedBody(3, 30).body)
    expect(await storeOutputFromUrl(env, 'https://cdn.example/v.mp4', 'k', LIMITS)).toBe(true)
    expect(puts).toEqual([{ key: 'k', size: 90, streamed: false }])
  })

  it('下载失败抛错，交给队列重试', async () => {
    const { env } = media()
    serve('nope', {}, 503)
    await expect(storeOutputFromUrl(env, 'https://cdn.example/v.mp4', 'k', LIMITS)).rejects.toThrow('HTTP 503')
  })
})

/** 新共用入口验证真实流/bytes分支，旧五个Workers桥用例保持。 */
it('有长正文保留原body identity，无长正文以真实bytes交给writer', async () => {
  const response = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-length': '3' } })
  const putStream = vi.fn(async () => {}), putBytes = vi.fn(async () => {})
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(response).mockResolvedValueOnce(new Response(new Uint8Array([4, 5])))
  const original = response.body
  await downloadOutput({ putStream, putBytes }, 'https://fixture.invalid', 'known', LIMITS, transport)
  expect(putStream).toHaveBeenCalledWith('known', original)
  expect(putBytes).not.toHaveBeenCalled()
  await downloadOutput({ putStream, putBytes }, 'https://fixture.invalid', 'unknown', LIMITS, transport)
  expect(putBytes).toHaveBeenCalledWith('unknown', new Uint8Array([4, 5]))
})

it('超限真实取消，未知运输及writer异常保持原对象和stack', async () => {
  const cancel = vi.fn(), putStream = vi.fn(async () => {}), putBytes = vi.fn(async () => {})
  const response = new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '1001' } })
  expect(await downloadOutput({ putStream, putBytes }, 'https://fixture.invalid', 'key', LIMITS, async () => response)).toBe(false)
  expect(cancel).toHaveBeenCalledTimes(1); expect(putStream).not.toHaveBeenCalled()
  const failure = new Error('original-download-failure'), stack = failure.stack
  await expect(downloadOutput({ putStream, putBytes }, 'https://fixture.invalid', 'key', LIMITS, async () => { throw failure })).rejects.toBe(failure)
  putBytes.mockRejectedValueOnce(failure)
  await expect(downloadOutput({ putStream, putBytes }, 'https://fixture.invalid', 'key', LIMITS, async () => new Response('small'))).rejects.toBe(failure)
  expect(failure.stack).toBe(stack)
})

it('VPS桥只复用现storage能力，缓冲bytes经真实流运输', async () => {
  const received: number[][] = []
  const put = vi.fn(async (_key: string, body: ReadableStream<Uint8Array>, contentType: string) => {
    expect(contentType).toBe('video/mp4')
    received.push([...new Uint8Array(await new Response(body).arrayBuffer())])
  })
  await outputWriterFromStorage({ put }).putBytes('key', new Uint8Array([1, 2, 3]))
  expect(received).toEqual([[1, 2, 3]])
})

it('声明正长度但真实正文缺失时，共用入口及默认Workers桥均拒绝且零put', async () => {
  const putStream = vi.fn(async () => {}), putBytes = vi.fn(async () => {})
  const empty = () => new Response(null, { headers: { 'content-length': '8' } })
  await expect(downloadOutput({ putStream, putBytes }, 'https://fixture.invalid', 'key', LIMITS, async () => empty()))
    .rejects.toThrow('download output failed: empty body')
  expect(putStream).not.toHaveBeenCalled(); expect(putBytes).not.toHaveBeenCalled()
  const { env, puts } = media()
  const put = vi.spyOn(env.MEDIA, 'put')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => empty())
  await expect(storeOutputFromUrl(env, 'https://fixture.invalid', 'key', LIMITS)).rejects.toThrow('download output failed: empty body')
  expect(puts).toEqual([])
  expect(put).not.toHaveBeenCalled()
})
