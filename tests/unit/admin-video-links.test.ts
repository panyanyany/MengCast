import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Route as Generations } from '../../src/routes/admin/generations'
import { Route as Takedowns } from '../../src/routes/admin/takedowns'
import { Route as User } from '../../src/routes/admin/users.$id'

// 路由注册、会话和数据是测试装配；预览链接由真实三个页面组件渲染。
vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react')
  return { createFileRoute: () => (options: object) => ({ options, useParams: () => ({ id: 'user' }) }),
    Link: ({ children }: { children: ReactNode }) => createElement('span', null, children) }
})
vi.mock('../../src/lib/session', () => ({ useSession: () => ({ status: 'authenticated', user: { id: 'admin', role: 'admin' } }) }))
vi.mock('../../src/components/admin', async () => {
  const { createElement } = await import('react')
  const generation = { id: 'video-owned', user_id: 'user', status: 'succeeded', output_r2_key: 'owned.mp4', attempts: 1,
    provider_cost_cents: null, credits_cost: 1, duration_seconds: 5, durationSeconds: 5, creditsCost: 1 }
  const data = { generations: [generation], revenuePerCreditCents: null,
    takedowns: [{ id: 'report', generation_id: generation.id, has_output: 1, status: 'removed', reason: 'other' }],
    user: { id: 'user', email: 'owned@example.test', status: 'deleted', role: 'user', credits: 0 },
    subscriptions: [], orders: [], grants: [], ledger: [], audit: [], generationStats: [], spend: [] }
  return { AdminPage: ({ children }: { children: ReactNode }) => createElement('section', null, children),
    FilterSelect: () => null, LoadState: () => null, Pager: () => null, Status: () => null, PAGE_SIZE: 20,
    money: String, shortDate: () => '', marginCents: () => null, adminAction: vi.fn(), promptNote: vi.fn(),
    useAdminData: () => ({ data, loading: false, stale: false, unavailable: false, reload: vi.fn() }) }
})
afterEach(() => vi.unstubAllGlobals())

for (const [name, route] of [['generations', Generations], ['takedowns', Takedowns], ['user', User]] as const) {
  const render = () => renderToStaticMarkup(createElement(route.options.component!))
  it.each(['vps', 'workers', 'legacy'])(`${name}实际预览按运行时公开API导航：%s`, target => {
    const relativeApi = target === 'legacy'
    vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: target === 'vps' ? 'vps' : 'workers',
      siteUrl: 'https://website.example', apiUrl: relativeApi ? 'https://website.example' : 'https://api.example', relativeApi })
    const prefix = relativeApi ? '' : 'https://api.example'
    expect(render()).toContain(`href="${prefix}/api/admin/generations/video-owned/video"`)
  })
  it(`${name}缺少公开配置时不能猜测成片来源`, () => {
    expect(render).toThrow('Missing public build configuration')
  })
}
