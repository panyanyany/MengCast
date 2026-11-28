import type { AppContext } from '../types'
import { isIndexable } from '../util'
import { createSeoRoutes as shared } from '../seo'

/** 默认Workers只在robots请求读取部署索引策略，其余响应共用公共工厂。 */
export function createSeoRoutes(provided?: { indexable: boolean }) {
  return shared<AppContext>(provided ?? (c => ({ indexable: isIndexable(c.env) })))
}
export const seoRoutes = createSeoRoutes()
