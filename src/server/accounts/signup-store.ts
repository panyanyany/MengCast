import type { RequestAttribution } from '../attribution'
import type { LedgerEntry } from '../domain/ledger'
import type { SignupReferral } from '../domain/referral'
import type { UserRow } from '../domain/rows'

export interface SignInProfile {
  email: string
  name: string | null
  picture: string | null
  googleSub: string | null
  country: string | null
  locale: string | null
  attribution?: RequestAttribution | null
  referral?: SignupReferral | null
}

export interface SignupCommand {
  profile: SignInProfile
  id: string
  now: string
  admin: boolean
  signupBonusCredits: number
  signupBonusValidDays: number
  deletedEmailHash: string
}

export interface SignupSnapshot {
  existing: UserRow | null
  returning: boolean
}

export type SignupPlan =
  | { kind: 'existing'; user: UserRow }
  | { kind: 'new'; user: UserRow; bonus: LedgerEntry | null; referral: SignupReferral | null }

/** 平台在身份锁内重读快照并执行共用政策；账户、赠送及邀请绑定原子提交。 */
export interface SignupStore {
  signup(command: SignupCommand): Promise<UserRow>
}
