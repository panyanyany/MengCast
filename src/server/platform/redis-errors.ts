/** 仅表示依赖不可用；宿主负责映射503，不能把程序或协议错误当作超限。 */
export class RedisUnavailableError extends Error {
  constructor(cause: unknown) { super('Redis unavailable', { cause }) }
}
