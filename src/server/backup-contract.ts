/** 数据库备份完成结果，不包含连接或对象存储绑定。 */
export interface BackupSummary {
  key: string
  tables: number
  rows: number
  bytes: number
  deleted: string[]
}
