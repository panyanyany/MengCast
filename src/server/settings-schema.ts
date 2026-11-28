import { LOCALES, LOCALE_META, site, type Locale } from '#/config/site'
import { ApiError } from './util'

// 运营设置的类型、默认值与严格规则共用一份；此模块不依赖HTTP、数据库或缓存。
export type RuntimeSettings = {
  maintenance: boolean
  checkoutPaused: boolean
  paymentProvider: string
  signupBonusCredits: number
  signupBonusValidDays: number
  referralRewardCredits: number
  generationDailyCap: number
} & Record<`announcement.${Locale}`, string>

export type SettingKey = keyof RuntimeSettings

type FieldBase = { key: SettingKey; label: string; help: string }
export type SettingField =
  | (FieldBase & { kind: 'bool' })
  | (FieldBase & { kind: 'int'; min: number; max: number })
  | (FieldBase & { kind: 'text'; maxLength: number })
  | (FieldBase & { kind: 'select'; options: Array<{ value: string; label: string }> })

const referralOn = site.referralRewardCredits > 0

export const SETTING_FIELDS: readonly SettingField[] = [
  {
    key: 'maintenance',
    kind: 'bool',
    label: '维护模式',
    help: '暂停新的生成和下单（返回 503），前台每页顶部显示维护提示。登录、查看、下载和支付回调照常；管理员不受限制，便于验证',
  },
  {
    key: 'checkoutPaused',
    kind: 'bool',
    label: '暂停收款',
    help: '支付商还没开通或临时出问题时打开：价格页的购买按钮变成“支付即将开放”，新下单返回 503。生成、已建订单的支付回调照常；管理员不受限制，便于验证',
  },
  {
    key: 'paymentProvider',
    kind: 'select',
    options: [
      { value: '', label: '跟随部署配置（PAYMENT_PROVIDER）' },
      { value: 'waffo', label: 'Waffo' },
      { value: 'dodo', label: 'Dodo Payments' },
      { value: 'stripe', label: 'Stripe' },
    ],
    label: '收款渠道',
    help: '新订单用哪家支付商收款，保存前会检查它的密钥和商品 ID 是否齐全。已有订单的退款、查单和订阅续费、取消仍走原支付商；各家的 webhook 都保持开着',
  },
  ...LOCALES.map(
    (locale): SettingField => ({
      key: `announcement.${locale}`,
      kind: 'text',
      maxLength: 200,
      label: `全站公告（${LOCALE_META[locale].name}）`,
      help: '显示在这个语言每个页面的顶部，纯文本，留空不显示',
    }),
  ),
  { key: 'signupBonusCredits', kind: 'int', min: 0, max: 1000, label: '注册赠送积分', help: '新用户注册时发放，0 = 不送。只影响之后注册的用户' },
  { key: 'signupBonusValidDays', kind: 'int', min: 0, max: 3650, label: '赠送积分有效期（天）', help: '0 = 永不过期' },
  {
    key: 'referralRewardCredits',
    kind: 'int',
    min: 0,
    max: referralOn ? 1000 : 0,
    label: '邀请奖励积分',
    help: referralOn
      ? '好友首单付款后给邀请人发的积分，0 = 暂停邀请（隐藏邀请卡片，链接不再绑定）'
      : 'site.ts 里 referralRewardCredits 为 0，邀请功能已关闭；在 site.ts 开启后才能在这里调整（隐私政策按 site.ts 生成）',
  },
  {
    key: 'generationDailyCap',
    kind: 'int',
    min: 0,
    max: 1_000_000,
    label: '全站每日生成上限',
    help: '每个 UTC 自然日最多创建多少个生成任务（失败退款的也算），0 = 不限。用来封顶服务商费用，超出返回 429',
  },
]

export const DEFAULT_SETTINGS: RuntimeSettings = {
  maintenance: false,
  checkoutPaused: false,
  paymentProvider: '',
  ...(Object.fromEntries(LOCALES.map((locale) => [`announcement.${locale}`, ''])) as Record<`announcement.${Locale}`, string>),
  signupBonusCredits: site.signupBonusCredits,
  signupBonusValidDays: site.signupBonusValidDays,
  referralRewardCredits: site.referralRewardCredits,
  generationDailyCap: 0,
}

const fieldOf = (key: string) => SETTING_FIELDS.find((f) => f.key === key)

function isValid(field: SettingField, value: unknown) {
  if (field.kind === 'bool') return typeof value === 'boolean'
  if (field.kind === 'int') return Number.isInteger(value) && (value as number) >= field.min && (value as number) <= field.max
  if (field.kind === 'select') return field.options.some((option) => option.value === value)
  return typeof value === 'string' && value.length <= field.maxLength
}

// 缺行才用默认；已删除字段忽略，已知字段损坏不能改变实际业务配置。
export function mergeSettings(stored: unknown): RuntimeSettings {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Invalid stored settings: expected object')
  const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS }
  for (const [key, value] of Object.entries(stored)) {
    const field = fieldOf(key)
    if (!field) continue
    if (!isValid(field, value)) {
      // 原值可能误存敏感信息；错误只使用受控键与固定规则，不附原始解析异常。
      const reason = field.kind === 'bool' ? 'expected boolean'
        : field.kind === 'int' ? 'expected bounded integer'
          : field.kind === 'select' ? 'unsupported option' : 'expected bounded text'
      throw new Error(`Invalid stored setting ${field.key}: ${reason}`)
    }
    merged[key] = value
  }
  return merged as RuntimeSettings
}

// 后台提交的修改：未知字段或值不合法时整体拒绝（400 invalid_setting，message 说明是哪一项）
export function parseSettingsPatch(input: unknown): Partial<RuntimeSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError(400, 'invalid_setting', '没有要保存的参数')
  const entries = Object.entries(input as Record<string, unknown>)
  if (entries.length === 0) throw new ApiError(400, 'invalid_setting', '没有要保存的参数')
  const patch: Record<string, unknown> = {}
  for (const [key, raw] of entries) {
    const field = fieldOf(key)
    if (!field) throw new ApiError(400, 'invalid_setting', `未知参数：${key}`)
    // 公告只存一行纯文本
    const value = field.kind === 'text' && typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : raw
    if (!isValid(field, value)) {
      const rule =
        field.kind === 'int'
          ? `${field.min}–${field.max} 的整数`
          : field.kind === 'text'
            ? `不超过 ${field.maxLength} 个字符`
            : field.kind === 'select'
              ? `以下之一：${field.options.map((option) => option.value || '(空)').join('、')}`
              : '开或关'
      throw new ApiError(400, 'invalid_setting', `${field.label}：应为${rule}`)
    }
    patch[key] = value
  }
  return patch as Partial<RuntimeSettings>
}

/** 已删除字段先忽略；已知字段坏JSON只报告受控键，不附带可能泄露原值的解析异常。 */
export function parseStoredSettings(rows: readonly { key: string; value: string }[]): Record<string, unknown> {
  const stored: Record<string, unknown> = {}
  for (const row of rows) {
    if (!fieldOf(row.key)) continue
    try {
      stored[row.key] = JSON.parse(row.value)
    } catch {
      throw new Error(`Invalid stored setting ${row.key}: invalid JSON`)
    }
  }
  return stored
}
