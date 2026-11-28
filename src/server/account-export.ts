import { site } from '#/config/site'
import { nowIso } from './util'
import type { AccountExportStore } from './accounts/export-store'

// 个人数据导出（GDPR 第 15、20 条：访问权与可携带权），个人中心“导出我的数据”下载为 JSON。
// 只导出本人的数据和能直接看懂的字段：支付商内部 ID 只保留订单号；R2 路径、模型请求 ID、内部错误详情不导出；
// 别人对本人视频的举报属于举报人的数据，不导出（生成记录的 removedAt 会体现下架）。
// 邀请记录只导出本人这一侧：不带对方的用户 ID 和邮箱，也不带 IP 哈希。
// 媒体文件本身不打包，保留期内可在个人中心逐个下载。
type Row = Record<string, unknown>

// attribution 列存的是 JSON 字符串，导出时展开；解析失败就保留原文
function expandJson(row: Row) {
  if (typeof row.attribution !== 'string') return row
  try {
    return { ...row, attribution: JSON.parse(row.attribution) as unknown }
  } catch {
    return row
  }
}

/** 平台只提供本人快照，公开导出沿用元信息及 JSON 字段展开。 */
export async function exportUserData({ store }: { store: AccountExportStore }, userId: string) {
  const snapshot = await store.snapshot(userId)
  const sections = { ...snapshot, account: snapshot.account.map(expandJson), orders: snapshot.orders.map(expandJson) }
  const { account, ...rest } = sections
  return {
    exportedAt: nowIso(),
    site: { name: site.brandName, url: `https://${site.domain}`, contact: site.supportEmail },
    account: account[0] ?? null,
    ...rest,
  }
}

/** 附件响应头使用 ASCII 文件名，中文品牌使用站点域名前缀。 */
export function exportFileName(date = new Date()) {
  const brand = site.brandName.replace(/\s+/g, '-').toLowerCase()
  const prefix = /^[a-z0-9-]+$/.test(brand) ? brand : site.domain.split('.')[0]
  return `${prefix}-my-data-${date.toISOString().slice(0, 10)}.json`
}
