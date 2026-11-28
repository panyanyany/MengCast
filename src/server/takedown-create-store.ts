/** 业务层完成校验、定位和SLA计算后提交可信举报；存储不校验生成或用户存在性。 */
export interface TakedownCreateCommand {
  id: string
  reporterName: string
  reporterEmail: string
  reporterUserId: string | null
  contentRef: string
  generationId: string | null
  reason: string
  details: string | null
  isDepicted: boolean
  signature: string
  dueAt: string
  locale: string | null
  createdAt: string
}
/** 创建固定open举报，分享定位是普通单次读取，不承诺与创建共享快照。 */
export interface TakedownCreateStore {
  insert(command: TakedownCreateCommand): Promise<void>
  generationIdByShareId(shareId: string): Promise<string | null>
}
