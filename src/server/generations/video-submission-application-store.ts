/** 只应用已持久video事实；不接收新的remote ID/metadata，不借initial的NULL live资格。 */
export interface VideoSubmissionApplicationCommand {
  generationId: string; planId: string; claimToken: string; now: string
}
export interface VideoSubmissionApplicationStore {
  applyAccepted(command: VideoSubmissionApplicationCommand): Promise<{ kind: 'applied' | 'existing' | 'not_matched' }>
}
/** 时间规范与身份明确，不把空身份或未知时间作为成功恢复。 */
export function assertVideoApplication(c: VideoSubmissionApplicationCommand) {
  if ([c.generationId,c.planId,c.claimToken,c.now].some(value => typeof value !== 'string' || !value.trim())
    || !Number.isFinite(Date.parse(c.now)) || c.now.length !== 24 || new Date(c.now).toISOString() !== c.now) throw new Error('Invalid video submission application')
}
