import type { OrderRow } from './domain/rows'

/** 报表保留存储聚合字段；窗口与来源合并由共用HTTP业务处理。 */
export interface AdminReportRevenue { key: string; currency: string; orders: number; cents: number; refunded_cents: number }
export interface AdminReportDaily { day: string; currency: string; orders: number; cents: number }
export interface AdminReportCount { key: string; n: number }
export interface AdminReportFunnel { signups: number; checkout: number; paid: number; generated: number }
export interface AdminReportRefund { currency: string; gross_cents: number; refunded_cents: number; refunded_orders: number; orders: number }
export interface AdminReport {
  daily: AdminReportDaily[]
  bySource: AdminReportRevenue[]
  byCountry: AdminReportRevenue[]
  byProvider: AdminReportRevenue[]
  byPackage: AdminReportRevenue[]
  visits: number
  visitsBySource: AdminReportCount[]
  signupsBySource: AdminReportCount[]
  funnel: AdminReportFunnel
  refunds: AdminReportRefund[]
}
/** 普通十类查询不承诺同一财务快照，不接Env、鉴权或CSV职责。 */
export interface AdminReportQueryStore { readReport(since: string, sinceDay: string): Promise<AdminReport> }

/** 固定原21列，不含内部账务、用户标识或支付配置字段。 */
export type AdminOrderExportRow = Pick<OrderRow, 'id' | 'provider' | 'package_id' | 'credits' | 'amount_cents' | 'currency' | 'status' |
  'paid_amount_cents' | 'paid_currency' | 'refunded_amount_cents' | 'refunded_credits' | 'source' | 'medium' | 'campaign' |
  'country' | 'device' | 'provider_payment_id' | 'created_at' | 'paid_at' | 'refunded_at'> & { email: string }
/** 后台跨用户订单读取；窗口按创建时间，不负责CSV格式化或HTTP鉴权。 */
export interface AdminOrderExportQueryStore { listOrders(since: string): Promise<AdminOrderExportRow[]> }
