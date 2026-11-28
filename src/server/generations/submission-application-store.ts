/** 仅应用已持久收据；调用者不能注入新的远端身份或metadata。 */
export interface InitialSubmissionApplicationCommand {
  generationId: string
  stage: 'single' | 'scene'
  planId: string
  claimToken: string
  now: string
}
export interface InitialSubmissionApplicationStore {
  applyAccepted(command: InitialSubmissionApplicationCommand): Promise<{ kind: 'applied' | 'existing' | 'not_matched' }>
}
/** 身份与时间均显式传入；不接收video阶段或空身份。 */
export function assertApplicationCommand(command: InitialSubmissionApplicationCommand) {
  if (!['single', 'scene'].includes(command.stage)
    || [command.generationId, command.planId, command.claimToken, command.now].some(value => typeof value !== 'string' || !value.length)) {
    throw new Error('Invalid initial submission application')
  }
}
