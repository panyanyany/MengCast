import { describe, expect, it, vi } from 'vitest'
import { discoverEditorialMedia, downloadEditorialMedia, editorialImageDimensions, inspectEditorialSource, limitedBody, type EditorialMedia } from '../../scripts/editorial-discovery'

const source = 'https://science.example/mission'

function dependencies(html: string) {
  const search = vi.fn(async () => Response.json({ web: { results: [{ url: source, title: 'Mission' }] } }))
  const resolve = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }])
  const request = vi.fn(async (_url: URL) => new Response(html, { headers: { 'content-type': 'text/html' } }))
  return { search, resolve, request }
}

describe('候选素材补查', () => {
  it('准确区分内容长度声明与流式读取超过体积上限', async () => {
    await expect(limitedBody(new Response('short', { headers: { 'content-length': '120' } }), 10)).rejects.toMatchObject({
      bytes: 120, limitBytes: 10, sizeSource: 'declared',
    })
    await expect(limitedBody(new Response('12345678901', { headers: { 'content-length': '1' } }), 10)).rejects.toMatchObject({
      bytes: 11, limitBytes: 10, sizeSource: 'read',
    })
  })

  it('有效空结果不会触发备用供应商或原文读取', async () => {
    const deps = dependencies('')
    deps.search.mockResolvedValueOnce(Response.json({ organic_results: [] }))
    await expect(discoverEditorialMedia('archive', { provider: 'scrappa', apiKey: 'first-key' }, deps, {
      fallbacks: [{ provider: 'brave', apiKey: 'second-key' }],
    })).resolves.toEqual([])
    expect(deps.search).toHaveBeenCalledTimes(1)
    expect(deps.request).not.toHaveBeenCalled()
  })

  it('从已核实的页面列出明确链接和媒体，且只读取原文一次', async () => {
    const deps = dependencies(`
      <title>Research Mission</title>
      <meta property="article:published_time" content="2026-11-24T12:00:00Z">
      <nav><a href="/account">网站账户</a><p>非原文</p></nav>
      <main>
        <header><p>导航文字</p></header>
        <p>卫星<strong>顺利入轨</strong>。<span hidden>隐藏细节</span></p>
        <p style="display: none">隐私字段</p>
        <p>任务组已经开始校验通信链路。</p>
        <a href="/archive/demo#introduction">机构<b>演示</b><span hidden>非公开文字</span></a>
        <a href="/archive/demo#duplicate">同一演示</a>
        <a href="http://127.0.0.1/secret">私网</a>
        <a href="https://staff:secret@example.org/file">内嵌凭据</a>
        <a href="/mission#contact">页内目录</a>
        <iframe src="https://iframe.example/embed"></iframe>
        <img src="/archive/photo.jpg" alt="装配图" data-license="https://creativecommons.org/licenses/by/4.0/">
      </main>
    `)

    await expect(inspectEditorialSource(source, deps)).resolves.toEqual({
      source,
      title: 'Research Mission',
      published: '2026-11-24T12:00:00Z',
      text: '卫星顺利入轨。 任务组已经开始校验通信链路。',
      links: [{ url: 'https://science.example/archive/demo', label: '机构演示' }],
      media: [expect.objectContaining({
        id: expect.any(String), kind: 'image', source, url: 'https://science.example/archive/photo.jpg',
        title: 'Research Mission', caption: '装配图', license: 'allowed',
      })],
    })
    expect(deps.request).toHaveBeenCalledExactlyOnceWith(new URL(source), { address: '93.184.216.34', family: 4 })
    expect(deps.search).not.toHaveBeenCalled()
  })

  it('主供应商无权访问时由备用网页搜索继续取得素材，并保留脱敏诊断', async () => {
    const deps = dependencies('<meta property="og:image" content="/archive/photo.jpg">')
    deps.search.mockResolvedValueOnce(new Response('private diagnostic', { status: 403 }))
    const attempts = vi.fn()
    const media = await discoverEditorialMedia('Terra archive', { provider: 'scrappa', apiKey: 'first-key' }, deps, {
      fallbacks: [{ provider: 'brave', apiKey: 'second-key' }],
      onAttempt: attempts,
    })

    expect(media).toMatchObject([{ source, url: 'https://science.example/archive/photo.jpg' }])
    expect(deps.search).toHaveBeenNthCalledWith(1,
      new URL('https://scrappa.co/api/search?query=Terra+archive&amount=5'),
      expect.objectContaining({ headers: { accept: 'application/json', 'X-API-KEY': 'first-key' } }),
    )
    expect(deps.search).toHaveBeenNthCalledWith(2,
      new URL('https://api.search.brave.com/res/v1/web/search?q=Terra+archive&count=5'),
      expect.objectContaining({ headers: { accept: 'application/json', 'X-Subscription-Token': 'second-key' } }),
    )
    expect(attempts.mock.calls).toEqual([
      [{ provider: 'scrappa', attempt: 1, result: 'credentials', status: 403, elapsedMs: expect.any(Number) }],
      [{ provider: 'brave', attempt: 1, result: 'success', elapsedMs: expect.any(Number) }],
    ])
  })

  it('通过 Scrappa 请求 Google 自然搜索结果，再读取候选原站', async () => {
    const deps = dependencies('<meta property="og:image" content="/archive/photo.jpg">')
    deps.search.mockResolvedValueOnce(Response.json({ organic_results: [{ link: source, title: 'Mission' }] }))

    const media = await discoverEditorialMedia('Terra archive', { provider: 'scrappa', apiKey: 'test-key' }, deps)

    expect(deps.search).toHaveBeenCalledExactlyOnceWith(
      new URL('https://scrappa.co/api/search?query=Terra+archive&amount=5'),
      expect.objectContaining({ headers: { accept: 'application/json', 'X-API-KEY': 'test-key' }, redirect: 'error' }),
    )
    expect(deps.request).toHaveBeenCalledExactlyOnceWith(new URL(source), { address: '93.184.216.34', family: 4 })
    expect(media).toMatchObject([{ title: 'Mission', source, url: 'https://science.example/archive/photo.jpg', license: 'unknown' }])
  })

  it('从来源页面取得候选，保留出处、报道日期和未知许可', async () => {
    const deps = dependencies(`
      <meta property="og:image" content="/archive/photo.jpg">
      <meta property="og:video" content="/media/orbit.mp4">
      <meta property="article:published_time" content="2026-11-17">
    `)
    await expect(discoverEditorialMedia('Terra archive', { apiKey: 'fake' }, deps)).resolves.toEqual([
      expect.objectContaining({ id: expect.any(String), kind: 'image', url: 'https://science.example/archive/photo.jpg', source, title: 'Mission', published: '2026-11-17', license: 'unknown' }),
      expect.objectContaining({ id: expect.any(String), kind: 'video', url: 'https://science.example/media/orbit.mp4', source, title: 'Mission', published: '2026-11-17', license: 'unknown' }),
    ])
  })

  it('适用到指定图像的禁止条款会排除同一图像的重复发现记录', async () => {
    const deps = dependencies(`
      <meta property="og:image" content="/archive/protected.jpg">
      <meta property="og:video" content="/media/orbit.mp4">
      <script type="application/ld+json">
        {"@graph":[{"@type":"ImageObject","contentUrl":"/archive/protected.jpg","copyrightNotice":"Do not reproduce this photograph."}]}
      </script>
    `)
    const media = await discoverEditorialMedia('Terra archive', { apiKey: 'fake' }, deps)
    expect(media.map(item => item.url)).toEqual(['https://science.example/media/orbit.mp4'])
  })

  it('保留各素材自己的说明和拍摄日期，报道发布日期不会冒充拍摄日期', async () => {
    const deps = dependencies(`
      <meta property="article:published_time" content="2026-11-17">
      <meta property="og:image" content="/archive/photo.jpg">
      <script type="application/ld+json">
        {"@type":"ImageObject","contentUrl":"/archive/photo.jpg","caption":"发射前的装配图","dateCreated":"1999-06-02"}
      </script>
      <main>
        <img src="/archive/photo.jpg" alt="说明的较弱备选文本">
        <img src="/archive/second.jpg" alt="轨道设备测试现场">
        <video src="/media/orbit.mp4" aria-label="测试过程" data-captured-at="2002-11-12"></video>
      </main>
    `)
    const media = await discoverEditorialMedia('Terra archive', { apiKey: 'fake' }, deps)
    expect(media).toMatchObject([
      { url: 'https://science.example/archive/photo.jpg', caption: '发射前的装配图', createdAt: '1999-06-02', published: '2026-11-17' },
      { url: 'https://science.example/archive/second.jpg', caption: '轨道设备测试现场', published: '2026-11-17' },
      { url: 'https://science.example/media/orbit.mp4', caption: '测试过程', capturedAt: '2002-11-12', published: '2026-11-17' },
    ])
    expect(media[0]).not.toHaveProperty('capturedAt')
    expect(media[1]).not.toHaveProperty('capturedAt')
  })

  it('下载遇到跳往私网的重定向时停止，且从不向媒体站点发送搜索密钥', async () => {
    const deps = dependencies('')
    deps.resolve.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
    deps.request.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://private.example/clip.mp4' } }))
    const media: EditorialMedia = { id: 'clip', title: 'Mission', source, kind: 'video', url: 'https://science.example/clip.mp4', license: 'unknown' }
    await expect(downloadEditorialMedia(media, deps)).rejects.toThrow('非公网')
    expect(deps.request).toHaveBeenCalledExactlyOnceWith(new URL(media.url), { address: '93.184.216.34', family: 4 })
    expect(deps.search).not.toHaveBeenCalled()
  })

  it('拒绝超出实际下载上限和类型不符的响应', async () => {
    const deps = dependencies('')
    const media: EditorialMedia = { id: 'clip', title: 'Mission', source, kind: 'video', url: 'https://science.example/clip.mp4', license: 'unknown' }
    deps.request.mockResolvedValueOnce(new Response('<html></html>', { headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(33_554_433)); c.close() } }), {
        headers: { 'content-type': 'video/mp4' },
      }))
    await expect(downloadEditorialMedia(media, deps)).rejects.toThrow('素材类型')
    await expect(downloadEditorialMedia(media, deps)).rejects.toThrow('体积上限')
  })

  it('拒绝声称是视频的播放列表，只交付与声明类型一致的媒体', async () => {
    const deps = dependencies('')
    const headers = { 'content-type': 'video/mp4' }
    const signature = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109])
    deps.request.mockResolvedValueOnce(new Response('#EXTM3U\nhttps://other.example/clip.ts', { headers }))
      .mockResolvedValueOnce(new Response(signature, { headers }))
    const media: EditorialMedia = { id: 'clip', title: 'Mission', source, kind: 'video', url: 'https://science.example/clip.mp4', license: 'unknown' }
    await expect(downloadEditorialMedia(media, deps)).rejects.toThrow('文件签名')
    await expect(downloadEditorialMedia(media, deps)).resolves.toEqual({ bytes: Buffer.from(signature), contentType: 'video/mp4' })
  })

  it('不下载工作台无法预览的 GIF 和 AVIF', async () => {
    const deps = dependencies('')
    deps.request.mockResolvedValueOnce(new Response('GIF89a', { headers: { 'content-type': 'image/gif' } }))
      .mockResolvedValueOnce(new Response('....ftypavif', { headers: { 'content-type': 'image/avif' } }))
    const media: EditorialMedia = { id: 'image', title: 'Mission', source, kind: 'image', url: 'https://science.example/photo', license: 'unknown' }
    await expect(downloadEditorialMedia(media, deps)).rejects.toThrow('素材类型')
    await expect(downloadEditorialMedia(media, deps)).rejects.toThrow('素材类型')
  })

  it('图片缺少 alt 时继承同一 figure 的 figcaption 作为图注', async () => {
    const deps = dependencies(`
      <main>
        <figure>
          <img src="/images/peatland.jpg">
          <figcaption>航拍泥炭湿地与周边排水沟渠</figcaption>
        </figure>
      </main>
    `)
    const result = await inspectEditorialSource(source, deps)
    expect(result.media).toMatchObject([{
      url: 'https://science.example/images/peatland.jpg',
      caption: '航拍泥炭湿地与周边排水沟渠',
    }])
  })

  it('从 PNG、JPEG 和 WebP 文件头准确解析像素尺寸', () => {
    const png = Buffer.alloc(24)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(png, 0)
    png.writeUInt32BE(1280, 16)
    png.writeUInt32BE(720, 20)
    expect(editorialImageDimensions(png, 'image/png')).toEqual({ width: 1280, height: 720 })

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x38, 0x01, 0x90, 0x01, 0x01, 0x11, 0x00])
    expect(editorialImageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 400, height: 312 })

    const webp = Buffer.alloc(30)
    webp.write('RIFF', 0, 'ascii')
    webp.write('WEBP', 8, 'ascii')
    webp.write('VP8X', 12, 'ascii')
    // width - 1 = 959 (0x03bf), height - 1 = 539 (0x021b)
    webp[24] = 0xbf; webp[25] = 0x03; webp[26] = 0x00
    webp[27] = 0x1b; webp[28] = 0x02; webp[29] = 0x00
    expect(editorialImageDimensions(webp, 'image/webp')).toEqual({ width: 960, height: 540 })
  })
})
