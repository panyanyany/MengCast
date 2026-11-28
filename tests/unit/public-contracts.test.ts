import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { Generation, Order, PublicUser, Subscription } from '#/lib/api'
import { publicUser } from '#/server/auth'
import { publicGeneration, publicOrder } from '#/server/http'
import { publicSubscription } from '#/server/subscriptions'
import type { GenerationRow, OrderRow, UserRow } from '#/server/types'

// 从浏览器入口递归检查类型引用和运行时引用，防止类型搬移把平台依赖带入前端。
function browserDependencies(file: string, visited = new Set<string>()) {
  if (visited.has(file)) return visited
  visited.add(file)
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  for (const node of source.statements) {
    if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier) continue
    const specifier = (node.moduleSpecifier as ts.StringLiteral).text
    expect(specifier).not.toMatch(/^(node:|cloudflare:|@cloudflare\/)/)
    if (!specifier.startsWith('.') && !specifier.startsWith('#/')) continue
    const dependency = specifier.startsWith('#/') ? resolve('src', specifier.slice(2)) : resolve(dirname(file), specifier)
    expect(dependency).not.toContain('/src/server/')
    browserDependencies(`${dependency}.ts`, visited)
  }
  return visited
}

describe('浏览器公共数据契约', () => {
  it('公开映射的返回类型与既有浏览器类型一致', () => {
    expectTypeOf<ReturnType<typeof publicUser>>().toEqualTypeOf<PublicUser>()
    expectTypeOf<ReturnType<typeof publicGeneration>>().toEqualTypeOf<Generation>()
    expectTypeOf<ReturnType<typeof publicOrder>>().toEqualTypeOf<Order>()
    expectTypeOf<ReturnType<typeof publicSubscription>>().toEqualTypeOf<Subscription>()
  })

  it('浏览器 API 的整个依赖图不引用服务端或平台模块', () => {
    expect(browserDependencies(resolve('src/lib/api.ts')).size).toBeGreaterThan(0)
  })

  it('公开用户、生成和订单只返回允许字段，不泄露数据库记录', () => {
    // 完整私有记录交给真实投影；禁止通过空白 fixture 让泄露检查失效。
    const user: UserRow = { id: 'u', email: 'u@example.com', name: null, avatar_url: null,
      google_sub: 'private-google', role: 'user', status: 'active', credits: 10, locale: 'zh',
      country: 'CN', signup_source: 'private-source', signup_medium: null, signup_campaign: null,
      signup_device: null, attribution: 'private-attribution', created_at: '2026-10-27', last_login_at: null }
    const generation: GenerationRow = { id: 'g', user_id: user.id, template_id: 'template', duration_id: 'short',
      duration_seconds: 5, credits_cost: 5, upload_id: 'private-upload', status: 'succeeded', provider: 'mock',
      provider_request_id: 'private-request', provider_meta: 'private-meta', output_r2_key: 'private-key',
      error_code: null, error_message: 'private-error', attempts: 1, refunded: 0, provider_cost_cents: 1,
      created_at: '2026-10-27', started_at: null, completed_at: '2026-10-27', updated_at: '2026-10-27',
      expired_at: null, removed_at: null, share_id: null, share_poster_key: null, shared_at: null }
    const order: OrderRow = { id: 'o', user_id: user.id, provider: 'mock', package_id: 'p', credits: 10,
      amount_cents: 100, currency: 'USD', status: 'paid', provider_session_id: 'private-session',
      provider_order_id: 'private-order', provider_payment_id: 'private-payment', paid_amount: '1.00',
      paid_currency: 'USD', paid_amount_cents: 100, refunded_amount_cents: 0, refunded_credits: 0,
      source: null, medium: null, campaign: null, country: null, device: null, attribution: 'private-attribution',
      created_at: '2026-10-27', paid_at: '2026-10-27', refunded_at: null, updated_at: '2026-10-27',
      last_reconciled_at: null, subscription_id: null }
    expect(Object.keys(publicUser(user)).sort()).toEqual(['id', 'email', 'name', 'avatarUrl', 'role', 'credits', 'createdAt'].sort())
    expect(Object.keys(publicGeneration(generation)).sort()).toEqual(['id', 'templateId', 'durationId', 'durationSeconds',
      'creditsCost', 'status', 'errorCode', 'refunded', 'createdAt', 'completedAt', 'videoUrl', 'expired', 'removed', 'expiresAt', 'shareId'].sort())
    expect(Object.keys(publicOrder(order)).sort()).toEqual(['id', 'provider', 'packageId', 'credits', 'amountCents',
      'currency', 'paidAmountCents', 'paidCurrency', 'status', 'refundedAmountCents', 'refundedCredits', 'createdAt',
      'paidAt', 'refundedAt', 'subscriptionId'].sort())
    expect(publicGeneration(generation)).toMatchObject({ videoUrl: '/api/generations/g/video', refunded: false })
    expect(JSON.stringify([publicUser(user), publicGeneration(generation), publicOrder(order)])).not.toContain('private-')
  })
})
