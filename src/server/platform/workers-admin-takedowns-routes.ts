import { Hono } from 'hono'
import type { AdminTakedownQueryStore } from '../admin-takedown-query-store'
import { createD1AdminTakedownQueryStore } from './database/admin-takedown-query-store'
import { createWorkersTakedownResolutionDependencies } from './workers-takedown'

import { type TakedownResolutionDependencies } from '../takedown-resolution'
import { type TakedownResolutionEffectsDependencies } from '../takedown-resolution-effects'
import type { AppContext } from '../types'

import * as shared from '../admin-routes/takedowns'

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminTakedownQueryRoutes(provided?: { store: AdminTakedownQueryStore }) {
  return shared.createAdminTakedownQueryRoutes<AppContext>(provided ?? (c => { const env = c.env; return ({ store: createD1AdminTakedownQueryStore(env.DB) }) }))
}

/** Workers默认能力仅在请求到达共用工厂并通过权限后创建。 */
export function createAdminTakedownActionRoutes(provided?: {
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
}) {
  return shared.createAdminTakedownActionRoutes<AppContext>(provided ?? (c => { const env = c.env; return (createWorkersTakedownResolutionDependencies(env)) }))
}

export const adminTakedownRoutes = new Hono<AppContext>().route('/', createAdminTakedownQueryRoutes()).route('/', createAdminTakedownActionRoutes())
