import { Hono } from 'hono'

import { type ReferralQueryStore } from '../referral-query-store'
import { createD1ReferralQueryStore } from './database/referral-query-store'

import type { AppContext } from '../types'

import type { AdminReferralQueryStore } from '../admin-referral-query-store'
import { createD1AdminReferralQueryStore } from './database/admin-referral-query-store'
import * as shared from '../referrals'

/** Workers后台按请求装配原生存储，不缓存用户或权限。 */
export function createAdminReferralRoutes(provided?: { store: AdminReferralQueryStore }) {
  return shared.createAdminReferralRoutes<AppContext>(provided ?? (c => ({ store: createD1AdminReferralQueryStore(c.env.DB) })))
}

/** 旧后台挂载入口仅组合默认Workers工厂。 */
export function registerReferralAdminRoutes(routes: Hono<AppContext>) { routes.route('/', createAdminReferralRoutes()) }

/** 旧D1查询合同与原生能力共用同一邀请码业务。 */
export function ensureReferralCode(source: D1Database | ReferralQueryStore, userId: string) {
  return shared.ensureReferralCode('claimCode' in source ? source : createD1ReferralQueryStore(source), userId)
}
/** 旧D1汇总入口不改变读取结果。 */
export function referralSummary(source: D1Database | ReferralQueryStore, userId: string) {
  return shared.referralSummary('summary' in source ? source : createD1ReferralQueryStore(source), userId)
}
