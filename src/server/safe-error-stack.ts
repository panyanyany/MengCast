/** 只保留位置，不记录异常消息、函数名、URL或查询参数；支持源码与部署产物。 */
export function safeErrorStack(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  const frames = error.stack?.split('\n').flatMap(line => {
    const location = /^\s+at (?:[^()\n]* \()?(?:(?:file:\/\/)?[a-zA-Z0-9_./-]*\/)?((?:(?:src|tests|dist)\/[a-zA-Z0-9_./-]+\.[cm]?[jt]sx?|index\.js|node:internal\/[a-zA-Z0-9_./-]+):\d+:\d+)\)?$/.exec(line)?.[1]
    return location ? [`    at ${location}`] : []
  }) ?? []
  return frames.length ? frames.join('\n') : undefined
}
