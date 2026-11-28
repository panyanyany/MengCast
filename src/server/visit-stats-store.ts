/** 分类和日期由业务提供，存储只按完整联合键累加一次，不重复解释来源或设备。 */
export interface VisitStatsKey { day: string; source: string; medium: string; country: string; device: string }
/** 每个调用增加一次访问，不接受客户端指定增量或通用SQL。 */
export interface VisitStatsStore { increment(key: VisitStatsKey): Promise<void> }
