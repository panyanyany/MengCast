import { createContext, useContext } from 'react'

// Context必须位于独立模块，避免路由自动拆包分别创建提供端与读取端实例。
export const DashboardIdentity = createContext<(() => boolean) | null>(null)

/** 旧请求通过共享身份引用判断资格；真实缺少布局Provider时明确报错。 */
export function useDashboardIdentity() {
  const current = useContext(DashboardIdentity)
  if (!current) throw new Error('dashboard identity context missing')
  return current
}
