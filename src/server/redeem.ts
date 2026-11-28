import type { HttpAppContext } from './http-context'
import { resolveHttpDependencies, type HttpDependencies } from './http-dependencies'

import type { AdminRedeemStore, AdminRedeemQueryStore } from './admin-redeem-store'

import { Hono } from 'hono'

import { pageParams, readJson, requireAdmin } from './http'
import { csvCell } from './reports'
import type { RedeemStore } from './redeem-store'

import { ApiError, createId, nowIso } from './util'
export type { RedeemCodeRow } from './redeem-store'

// 兑换码：两种原生事务均将使用记录、次数和积分共同提交。
// 每个用户每个码一次由使用记录主键与稳定流水键 redeem:<code>:<userId> 保证。

// 随机码字母表：去掉易混的 I、O，0、1，正好 32 个字符；12 位约 60 bit，不可能被枚举
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const RANDOM_LENGTH = 12

export function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(RANDOM_LENGTH))
  return Array.from(bytes, (b) => ALPHABET[b & 31]).join('')
}

// 用户输入：忽略大小写、空格和连字符；只接受 4–32 位字母数字
export function normalizeCode(input: unknown) {
  if (typeof input !== 'string') return null
  const code = input.replace(/[\s-]/g, '').toUpperCase()
  return /^[A-Z0-9]{4,32}$/.test(code) ? code : null
}

// 展示用：随机码按 4 位分组，活动码原样
export function formatCode(code: string) {
  return code.length === RANDOM_LENGTH && [...code].every((ch) => ALPHABET.includes(ch)) ? code.match(/.{4}/g)!.join('-') : code
}

/** 兼容现有 D1 路由，原生运行时直接注入能力；资格、冲突和账务均交给原生事务。 */
export function redeemCode(store: RedeemStore, userId: string, code: string) {
  return store.redeem({ userId, code, now: nowIso() })
}

// ---------- 后台：生成、列表、导出、停用 ----------

const MAX_BATCH = 1000

function optionalDays(value: unknown) {
  if (value == null || value === '') return null
  const days = Number(value)
  return Number.isInteger(days) && days >= 1 && days <= 3650 ? days : undefined
}

/** 完整原生写能力；默认Workers按请求装配，读取由独立adapter注册。 */
export function createAdminRedeemWriteRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ store: AdminRedeemStore }, E>) {
  const routes = new Hono<E>()
  routes.post('/redeem-codes', async (c) => {
    const admin = requireAdmin(c)
    const body = await readJson<{
      credits: number
      count: number
      maxUses: number
      creditValidDays: number | null
      expiresInDays: number | null
      note: string
      code: string
    }>(c)
    const credits = Number(body.credits)
    if (!Number.isInteger(credits) || credits < 1 || credits > 100000) throw new ApiError(400, 'invalid_credits')
    const count = Number(body.count ?? 1)
    const maxUses = Number(body.maxUses ?? 1)
    if (!Number.isInteger(count) || count < 1 || count > MAX_BATCH) throw new ApiError(400, 'invalid_count')
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100000) throw new ApiError(400, 'invalid_max_uses')
    const creditValidDays = optionalDays(body.creditValidDays)
    const expiresInDays = optionalDays(body.expiresInDays)
    if (creditValidDays === undefined || expiresInDays === undefined) throw new ApiError(400, 'invalid_expiry')
    const note = (body.note ?? '').trim()
    if (!note || note.length > 200) throw new ApiError(400, 'note_required')
    // 指定的活动码（例如 LAUNCH2026）只能生成一个，通常配合 maxUses > 1
    const custom = body.code ? normalizeCode(body.code) : null
    if (body.code && !custom) throw new ApiError(400, 'invalid_code')
    if (custom && count !== 1) throw new ApiError(400, 'invalid_count')

    const now = nowIso()
    const expiresAt = expiresInDays ? new Date(Date.parse(now) + expiresInDays * 86400_000).toISOString() : null
    const batchId = createId('rdb')
    const auditId = createId('aud')
    const store = resolveHttpDependencies(provided, c).store
    let codes: string[] = []
    for (let attempt = 0; ; attempt++) {
      codes = custom ? [custom] : [...new Set(Array.from({ length: count }, generateCode))]
      const result = await store.createBatch({ adminUserId: admin.id, auditId, now, batchId, codes, credits, maxUses, creditValidDays, expiresAt, note })
      if (result === 'created') break
      if (custom) throw new ApiError(409, 'code_exists')
      // 仅精确码冲突可有限重生成；耗尽后保留最后driver异常与堆栈。
      if (attempt >= 2) throw result.cause
    }
    return c.json({ batchId, codes: codes.map(formatCode) }, 201)
  })

  routes.post('/redeem-codes/:code/disable', async (c) => {
    const admin = requireAdmin(c)
    const code = normalizeCode(c.req.param('code'))
    if (!code) throw new ApiError(404, 'not_found')
    await (resolveHttpDependencies(provided, c).store).disable({ adminUserId: admin.id, auditId: createId('aud'), now: nowIso(), code })
    return c.json({ ok: true })
  })
  return routes
}

/** 原生只读入口不挂写能力；每条GET和隐式HEAD先校验管理员。 */
export function createAdminRedeemQueryRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ store: AdminRedeemQueryStore }, E>) {
  const routes = new Hono<E>()
  routes.get('/redeem-codes', async c => {
    requireAdmin(c)
    const store = resolveHttpDependencies(provided, c).store
    const rows = await store.list({ ...pageParams(c), batch: c.req.query('batch'), q: c.req.query('q') })
    return c.json({ codes: rows.map(row => ({ ...row, display: formatCode(row.code) })) })
  })
  routes.get('/redeem-codes.csv', async c => {
    requireAdmin(c)
    const batch = c.req.query('batch')
    const store = resolveHttpDependencies(provided, c).store
    const rows = await store.exportBatch(batch)
    const columns = ['code', 'batch_id', 'credits', 'max_uses', 'used_count', 'credit_valid_days', 'expires_at', 'note', 'disabled_at', 'created_at'] as const
    // 复用统一CSV转义，保留BOM、CRLF及已有显示格式，不向浏览器开放导出上限。
    const lines = rows.map(row => columns.map(col => csvCell(col === 'code' ? formatCode(row.code) : row[col])).join(','))
    return c.body(`\uFEFF${[columns.join(','), ...lines].join('\r\n')}\r\n`, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="redeem-codes-${batch ?? 'all'}.csv"`,
    })
  })
  return routes
}

/** 完整管理入口必须整组提供查询和写事务，禁止只迁部分能力时静默回退D1。 */
export function createAdminRedeemRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<{ query: AdminRedeemQueryStore; write: AdminRedeemStore }, E>) {
  return new Hono<E>()
    .route('/', createAdminRedeemQueryRoutes<E>(c => ({ store: resolveHttpDependencies(provided, c).query })))
    .route('/', createAdminRedeemWriteRoutes<E>(c => ({ store: resolveHttpDependencies(provided, c).write })))
}

/** 默认Workers逐请求装配两种D1能力；用户兑换保持独立。 */
