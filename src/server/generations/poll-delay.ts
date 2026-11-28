/** 渠道频率是业务参数；错误示范：共用编排不代表可以把 NanoAPI 的 30 秒改成 20 秒。 */
export function singlePollDelay(provider: 'fal' | 'nanoapi' | 'yir'): number {
  return provider === 'nanoapi' ? 30 : 20
}

