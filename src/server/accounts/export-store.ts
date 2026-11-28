/** 本人快照只返回公开投影；平台实现保证全部分区来自同一快照。 */
export type ExportRow = Record<string, unknown>
export type ExportSections = Record<'account' | 'sessions' | 'orders' | 'subscriptions' | 'creditLedger' | 'creditGrants' | 'referredBy' | 'referralsSent' | 'uploads' | 'generations' | 'contactMessages' | 'takedownRequests' | 'emails', ExportRow[]>
export interface AccountExportStore { snapshot(userId: string): Promise<ExportSections> }
