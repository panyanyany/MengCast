/** 可信宿主计算阈值；读取候选不授予删除权限，认领仍须原子重核资格。 */
export interface MediaRetentionCandidateStore {
  uploads(input: RetentionCandidateInput): Promise<string[]>
  outputs(input: RetentionCandidateInput): Promise<string[]>
}

export interface RetentionCandidateInput {
  eligibleBefore: string
  limit: number
  userId?: string
}
