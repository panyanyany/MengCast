import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Route } from '../../src/routes/admin/reports'

// 只替换数据读取与后台布局；实际报表组件和公开地址策略共同渲染真实下载链接。
vi.mock('../../src/components/admin', async () => {
  const { createElement } = await import('react')
  return { AdminPage: ({ actions, children }: { actions: ReactNode; children: ReactNode }) => createElement('section', null, actions, children),
    FilterSelect: () => null, LoadState: () => null, money: (value: number, currency: string) => `${value} ${currency}`,
    useAdminData: () => ({ data: {
      refunds: [
        { currency: 'USD', orders: 2, gross_cents: 1000, refunded_cents: 200, refunded_orders: 1 },
        { currency: 'EUR', orders: 1, gross_cents: 500, refunded_cents: 0, refunded_orders: 0 },
      ],
      daily: [], sources: [], byCountry: [], byProvider: [], byPackage: [],
      funnel: { visits: 2, signups: 2, checkout: 1, paid: 0, generated: 0 },
    }, error: null, loading: false, reload: async () => {}, stale: false }) }
})
afterEach(() => vi.unstubAllGlobals())
const render = () => renderToStaticMarkup(createElement(Route.options.component!))

it.each(['vps', 'workers'])('后台CSV下载使用固定独立API，不能落在网站域名：%s', target => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target, siteUrl: 'https://website.example', apiUrl: 'https://api.example', relativeApi: false })
  expect(render()).toContain('href="https://api.example/api/admin/orders.csv?days=30"')
})
it('legacy同源保留相对下载链接', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'workers', siteUrl: 'https://website.example', apiUrl: 'https://website.example', relativeApi: true })
  expect(render()).toContain('href="/api/admin/orders.csv?days=30"')
})
it('公开配置缺失不能猜测网站或API来源', () => {
  expect(render).toThrow('Missing public build configuration')
})


it('经营报表按付款汇总净额并标明CSV是创建时间', () => {
  vi.stubGlobal('__PUBLIC_CONFIGURATION__', { target: 'vps', siteUrl: 'https://website.example', apiUrl: 'https://api.example', relativeApi: false })
  const html = render()
  expect(html).toContain('交易概览')
  expect(html).toContain('按付款时间统计')
  expect(html).toContain('800 USD')
  expect(html).toContain('500 EUR')
  expect(html).toContain('占访问 100.0%')
  expect(html).toContain('占注册 50.0%')
  expect(html).toContain('CSV（按创建时间）')
})
