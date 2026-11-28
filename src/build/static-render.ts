import { createElement } from 'react'
import { renderToReadableStream } from 'react-dom/server'
import { StartServer } from '@tanstack/react-start/server'
import { createSsrStreamResponse, defineHandlerCallback, getSsrStatus, transformReadableStreamWithRouter, waitForRequest } from '@tanstack/react-router/ssr/server'

/** 预渲染必须等待全部组件完成；Suspense 中的错误不能只输出 fallback 后宣称构建成功。 */
export const renderStaticPage = defineHandlerCallback(async ({ request, router, responseHeaders }) => {
  let failure: { error: unknown } | undefined
  let output: ReadableStream<Uint8Array> | undefined
  try {
    const stream = await renderToReadableStream(createElement(StartServer, { router }), {
      signal: request.signal,
      nonce: router.options.ssr?.nonce,
      progressiveChunkSize: Number.POSITIVE_INFINITY,
      onError(error) { failure ??= { error } },
    })
    const lifetime = new AbortController()
    // 沿用 Router 的注水、流期限及取消清理，避免等待 allReady 时失去原有生命周期边界。
    output = transformReadableStreamWithRouter(router, stream, {
      rendererSafePoint: 'script-close', signal: request.signal,
      onAbort: reason => lifetime.abort(reason),
    })
    await waitForRequest(stream.allReady, lifetime.signal)
    if (failure) throw failure.error
    return createSsrStreamResponse(router, new Response(output, { status: getSsrStatus(router), headers: responseHeaders }))
  } catch (error) {
    router.serverSsr?.cleanup()
    // 取消残余流只负责释放资源；取消故障不能替换最初的组件异常与堆栈。
    void output?.cancel(error).catch(() => {})
    throw error
  }
})
