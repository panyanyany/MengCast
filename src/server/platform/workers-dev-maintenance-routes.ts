import type { DevMaintenanceDependencies, DevMaintenancePolicy } from '../dev-maintenance-dependencies'
import { createCloudflareDevMaintenance } from './cloudflare-dev-maintenance'

import type { AppContext } from '../types'

import { createDevMaintenanceRoutes as shared } from '../routes/dev-maintenance'
import { isProduction } from '../util'

/** Workers默认开发工具使用同一可信门禁，显式原生能力必须和策略一起提供。 */
export function createDevMaintenanceRoutes(provided?: DevMaintenanceDependencies, policy?: DevMaintenancePolicy) {
  if ((provided === undefined) !== (policy === undefined)) throw new Error('Incomplete maintenance dependencies')
  return shared<AppContext>(provided ?? (c => createCloudflareDevMaintenance(c.env)),
    policy ?? (c => ({ production: isProduction(c.env), trustedClientIp: request => request.headers.get('cf-connecting-ip') })))
}
export const devMaintenanceRoutes = createDevMaintenanceRoutes()

export type { DevMaintenanceDependencies, DevMaintenancePolicy } from '../dev-maintenance-dependencies'
