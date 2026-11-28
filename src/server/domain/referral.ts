/** 注册时已验证的邀请线索；不携带HTTP或数据库连接。 */
export interface SignupReferral {
  code: string
  ipHash: string | null
}
