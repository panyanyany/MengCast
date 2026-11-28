import type { Context } from 'hono'
import type { HttpAppContext } from './http-context'

/** 固定能力和逐请求装配使用同一工厂合同；平台绑定由宿主闭包拥有。 */
export type HttpDependencies<T, E extends HttpAppContext> = T | ((context: Context<E>) => T)

/** 不缓存请求能力；配置、会话和连接策略按宿主约定逐请求解析。 */
export function resolveHttpDependencies<T, E extends HttpAppContext>(provided: HttpDependencies<T, E>, context: Context<E>): T {
  return typeof provided === 'function' ? (provided as (context: Context<E>) => T)(context) : provided
}
