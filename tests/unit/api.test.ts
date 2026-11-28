import { signInHref } from '#/lib/session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { publicApiHref } from '#/lib/public-configuration'
import { api, ApiRequestError, ApiProtocolError, errorCode } from '#/lib/api'

// 使用真实 Response 验证浏览器边界，不依赖数据库和平台运行时。
function respond(body: BodyInit | null, status = 200, type = 'application/json') {
  const fetcher = vi.fn().mockImplementation(async () => new Response(body, { status, headers: { 'Content-Type': type } }))
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

beforeEach(() => vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true }))
afterEach(() => vi.unstubAllGlobals())

describe('API 响应协议', () => {
  it('声明 JSON 的成功响应损坏时拒绝，不能作为正常 null 返回', async () => {
    respond('{broken')
    await expect(api('/api/me')).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  })

  it('协议异常保留原解析错误及堆栈链', async () => {
    respond('{broken')
    const error = await api('/api/me').catch((error: unknown) => error)
    expect(error).toBeInstanceOf(ApiProtocolError)
    expect(error).toMatchObject({ cause: expect.any(SyntaxError), stack: expect.any(String) })
    expect(errorCode(error)).toBe('invalid_response')
  })

  it.each(['application/json', 'application/problem+json; charset=utf-8', 'APPLICATION/JSON'])('接受 JSON 媒体类型 %s', async (type) => {
    respond('{"ok":true}', 200, type)
    await expect(api('/api/me')).resolves.toEqual({ ok: true })
  })

  it.each(['null', '[1,2]', '42', '"hello"'])('不对合法 JSON %s 擅加业务结构限制', async (body) => {
    respond(body)
    await expect(api('/api/me')).resolves.toEqual(JSON.parse(body))
  })

  it('204 显式无正文返回 void', async () => {
    respond(null, 204)
    await expect(api('/api/empty', { response: 'empty' })).resolves.toBeUndefined()
  })

  it('204 不能冒充默认 JSON 响应', async () => {
    respond(null, 204)
    await expect(api('/api/me')).rejects.toMatchObject({ status: 204, code: 'invalid_response' })
  })

  it('显式空正文不能吞掉意外的业务正文', async () => {
    respond('{"ok":true}')
    await expect(api('/api/empty', { response: 'empty' })).rejects.toBeInstanceOf(ApiProtocolError)
  })

  it.each(['', '<html>proxy failed</html>'])('成功非 JSON 响应拒绝而不暴露正文', async (body) => {
    respond(body, 200, 'text/html')
    await expect(api('/api/me')).rejects.toMatchObject({ status: 200, message: 'invalid_response' })
  })

  it.each([['text/html', '<html>private proxy detail</html>'], ['application/json', '{broken']])('失败 %s 保留 HTTP 状态', async (type, body) => {
    respond(body, 503, type)
    await expect(api('/api/me')).rejects.toMatchObject({ status: 503, code: 'http_503', message: 'http_503' })
  })

  it('业务错误保留安全的字符串错误码与说明', async () => {
    respond('{"error":"bad_origin","message":"denied"}', 403, 'application/problem+json')
    await expect(api('/api/me')).rejects.toMatchObject({ status: 403, code: 'bad_origin', message: 'denied' })
  })

  it.each(['null', '[]', '42', '{"error":{},"message":42}'])('不采用畸形错误字段 %s', async (body) => {
    respond(body, 500)
    await expect(api('/api/me')).rejects.toMatchObject({ status: 500, code: 'http_500', message: 'http_500' })
  })

  it.each([new Error('offline'), new DOMException('cancelled', 'AbortError')])('网络和取消异常保留原对象', async (failure) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure))
    await expect(api('/api/me')).rejects.toBe(failure)
    expect(errorCode(failure)).toBe(failure.name === 'AbortError' ? 'aborted' : 'network_error')
  })

  it('响应流中断保留原异常', async () => {
    const failure = new Error('stream interrupted')
    const body = new ReadableStream({ start(controller) { controller.error(failure) } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'application/json' } })))
    await expect(api('/api/me')).rejects.toBe(failure)
  })

  it('保持既有路径、凭据、请求信号及 JSON 请求体', async () => {
    const fetcher = respond('{}')
    const signal = new AbortController().signal
    await api('/api/test', { json: { value: 1 }, signal })
    expect(fetcher).toHaveBeenCalledWith('/api/test', {
      method: 'POST', credentials: 'same-origin', signal,
      body: '{"value":1}', headers: { 'Content-Type': 'application/json' },
    })
  })

  it('表单和二进制请求不经过 JSON 编码', async () => {
    const fetcher = respond('{}')
    const form = new FormData()
    form.set('file', 'test')
    await api('/api/upload', { form })
    expect(fetcher).toHaveBeenLastCalledWith('/api/upload', expect.objectContaining({ body: form }))
    const blob = new Blob(['jpeg'], { type: 'image/jpeg' })
    await api('/api/poster', { blob })
    expect(fetcher).toHaveBeenLastCalledWith('/api/poster', expect.objectContaining({ body: blob, headers: { 'Content-Type': 'image/jpeg' } }))
  })

  it('HTTP 错误码映射保持原契约', () => {
    expect(errorCode(new ApiRequestError(401, 'unauthorized'))).toBe('unauthorized')
  })
})


describe('固定公开API地址与凭据', () => {
  it('VPS独立API的JSON、表单和导航使用固定origin并携带cookie', async () => {
    vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
    const fetcher = respond('{}')
    await api('/api/me')
    expect(fetcher).toHaveBeenLastCalledWith('https://api.example/api/me', expect.objectContaining({ credentials: 'include' }))
    const form = new FormData(); form.set('file', 'bytes')
    await api('/api/upload', { form })
    expect(fetcher).toHaveBeenLastCalledWith('https://api.example/api/upload', expect.objectContaining({ credentials: 'include', body: form }))
    expect(publicApiHref('/api/auth/google/start?redirect=%2Fsettings')).toBe('https://api.example/api/auth/google/start?redirect=%2Fsettings')
  })

  it('Workers显式独立API也遵循配置，默认同源导航保留相对路径', async () => {
    expect(publicApiHref('/api/auth/google/start?redirect=%2F')).toBe('/api/auth/google/start?redirect=%2F')
    vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
    const fetcher = respond('{}'); await api('/api/me')
    expect(fetcher).toHaveBeenCalledWith('https://api.example/api/me', expect.objectContaining({ credentials: 'include' }))
  })

  it.each(['https://evil.example/api/me', '//evil.example/api/me', '/media/object', '/api/../private', '/api/%2e%2e/private'])('拒绝错误角色及越界地址且不外发：%s', async path => {
    const fetcher = respond('{}')
    await expect(api(path)).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('未注入构建配置明确失败，不能静默访问错误API', async () => {
    vi.stubGlobal('__PUBLIC_CONFIGURATION__', undefined)
    const fetcher = respond('{}')
    await expect(api('/api/me')).rejects.toThrow('Missing public build configuration')
    expect(fetcher).not.toHaveBeenCalled()
  })
})

it('实际signInHref沿API配置导航且无Google时保本地化登录页', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
  expect(signInHref({ googleClientId: 'client' }, '/zh/settings', '/zh/sign-in')).toBe('https://api.example/api/auth/google/start?redirect=%2Fzh%2Fsettings')
  expect(signInHref(null, '/zh/settings', '/zh/sign-in')).toBe('/zh/sign-in?redirect=%2Fzh%2Fsettings')
})
