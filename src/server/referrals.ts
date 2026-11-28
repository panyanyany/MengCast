import type { HttpAppContext } from './http-context'
import { resolveHttpDependencies, type HttpDependencies } from './http-dependencies'
import type { SignupReferral } from './domain/referral'
export type { SignupReferral } from './domain/referral'
import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie } from 'hono/cookie'
import { site } from '#/config/site'
import { ReferralCodeCollisionError, type ReferralQueryStore } from './referral-query-store'

import { sha256Hex } from './util'
import { requireAdmin } from './http'
import type { AdminReferralQueryStore } from './admin-referral-query-store'

// 邀请奖励：/i/<code> 只写 vt_ref cookie；注册时服务端读 cookie 绑定邀请人（不接受请求体里的邀请人）。
// 被邀请人第一笔付款入账时，在同一个 D1 batch 里给邀请人发积分；这笔订单退款（含部分退款）时整笔回收。
// 防刷：奖励只在真实付款后发；同一邀请人在同一 IP（IPv6 按 /64）下最多绑定 referralMaxPerIp 个账号，超出的记为 rejected；
// 每个邀请人 30 天内最多获得 referralMonthlyCap 次奖励（已回收的也算）。
// 奖励积分是后台运营参数（settings.ts，默认 site.referralRewardCredits），设为 0 暂停邀请：不再绑定、不再发奖，已发的照常回收。

export const REFERRAL_COOKIE = 'vt_ref'
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8
const MONTH_MS = 30 * 86400_000

/** 两种数据库共用资格政策；窗口包含已回收奖励，不给后续订单补发。 */
export function referralRejection(credits: number, status: string, recent: number) {
  return credits <= 0 ? 'paused' : status !== 'active' ? 'inviter_inactive' : recent >= site.referralMonthlyCap ? 'monthly_cap' : null
}

/** 奖励窗口保持原有滚动 30 天规则。 */
export function referralWindow(now: string) {
  return new Date(Date.parse(now) - MONTH_MS).toISOString()
}

export function normalizeReferralCode(input: unknown) {
  if (typeof input !== 'string') return null
  const code = input.trim().toUpperCase()
  return code.length === CODE_LENGTH && [...code].every((ch) => ALPHABET.includes(ch)) ? code : null
}

function generateReferralCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(CODE_LENGTH)), (b) => ALPHABET[b & 31]).join('')
}

// 只存加盐哈希，不存 IP；IPv6 取前 4 组（一户人家通常分到一个 /64）
export async function referralIpHash(secret: string | undefined, ip: string | null | undefined) {
  if (!ip) return null
  const key = ip.includes(':') ? ip.toLowerCase().split(':').slice(0, 4).join(':') : ip
  return (await sha256Hex(`referral-ip:${secret ?? ''}:${key}`)).slice(0, 32)
}

// 登录接口调用：读出并清掉 vt_ref（只有新用户注册时才会用来绑定）
export async function requestReferral<E extends HttpAppContext>(
  c: Context<E>, options: { active: boolean; sessionSecret?: string; clientIp: string | null },
): Promise<SignupReferral | null> {
  const code = normalizeReferralCode(getCookie(c, REFERRAL_COOKIE))
  if (!code) return null
  deleteCookie(c, REFERRAL_COOKIE, { path: '/' })
  // 登录显式传入本次已读取的配置，邀请资格不再自行读取宿主设置。
  if (!options.active) return null
  // 显式空地址表示宿主没有可信IP，不允许回退到客户端伪造的CF头。
  const clientIp = options.clientIp
  return { code, ipHash: await referralIpHash(options.sessionSecret, clientIp) }
}

// 第一次打开邀请卡片时生成邀请码；撞码（概率可忽略）换一个重试
/** 最多尝试三个随机候选；只有原生 store 确认的邀请码碰撞才允许重试。 */
export async function ensureReferralCode(store: ReferralQueryStore, userId: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await store.claimCode(userId, generateReferralCode()) } catch (error) {
      if (!(error instanceof ReferralCodeCollisionError)) throw error
      if (attempt === 2) throw error.cause
    }
  }
  throw new Error('Referral code attempts exhausted')
}

/** D1 旧调用与原生能力入口共用同一汇总结果合同。 */
export function referralSummary(store: ReferralQueryStore, userId: string) {
  return store.summary(userId)
}

/** 只读后台入口先鉴权；调用方整组提供原生统计，默认Workers按请求装配。 */
export function createAdminReferralRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ store: AdminReferralQueryStore }, E>) {
  const routes = new Hono<E>()
  routes.get('/referrals', async c => {
    requireAdmin(c)
    // 保留原 parseInt 窗口政策：非正数与非法值读取全部历史。
    const days = Number.parseInt(c.req.query('days') ?? '30', 10)
    const since = days > 0 ? new Date(Date.now() - days * 86400000).toISOString() : ''
    const store = resolveHttpDependencies(provided, c).store
    return c.json(await store.readStats(since))
  })
  return routes
}

/** 默认Workers保留现注册入口，不改用户绑定与奖励写路径。 */
