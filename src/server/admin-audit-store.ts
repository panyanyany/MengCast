/** 审计身份及时间来自可信调用方；同一命令重试不得重新生成ID。 */
export interface AdminAuditCommand {
  auditId: string
  adminUserId: string
  action: string
  targetType: string
  targetId: string
  detail?: unknown
  now: string
}

/** 独立动作记录不承诺与已提交业务或外部副作用原子，事务内审计保留原入口。 */
export interface AdminAuditStore {
  append(command: AdminAuditCommand): Promise<void>
}
