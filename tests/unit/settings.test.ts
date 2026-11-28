import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sellingPlans, site } from '#/config/site'
import { activePaymentProviderId } from '#/server/payments'
import { paymentProviderProblems } from '#/server/runtime-config'
import { DEFAULT_SETTINGS, mergeSettings, parseSettingsPatch } from '#/server/settings'
import { dailyCapGuard, generationsToday } from '#/server/platform/database/generation-guards'
import { getSettings } from '#/server/platform/workers-settings'
import { ApiError } from '#/server/util'
import { type Stmt, d1Shim, kvShim, migrate } from './d1-sqlite'

const invalid = (input: unknown) => {
  try {
    parseSettingsPatch(input)
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 400, code: 'invalid_setting' })
    return (error as ApiError).message
  }
  throw new Error('expected invalid_setting')
}

describe('后台提交的运营参数', () => {
  it('未知字段、类型不对、越界或超长都整体拒绝，并说明是哪一项', () => {
    expect(invalid({ signupBonusCredits: 10, FAL_KEY: 'x' })).toContain('FAL_KEY')
    expect(invalid({ signupBonusCredits: 1001 })).toContain('0–1000')
    expect(invalid({ signupBonusCredits: 1.5 })).toContain('注册赠送积分')
    expect(invalid({ signupBonusCredits: '10' })).toContain('注册赠送积分')
    expect(invalid({ generationDailyCap: -1 })).toContain('全站每日生成上限')
    expect(invalid({ maintenance: 'true' })).toContain('开或关')
    expect(invalid({ 'announcement.en': 'x'.repeat(201) })).toContain('200')
    expect(invalid({})).toBe('没有要保存的参数')
    expect(invalid([])).toBe('没有要保存的参数')
    expect(invalid(null)).toBe('没有要保存的参数')
  })

  it('公告压成一行纯文本；首尾和连续空白不算进长度', () => {
    expect(parseSettingsPatch({ 'announcement.zh': '  新功能\n上线   了 ', maintenance: true })).toEqual({ 'announcement.zh': '新功能 上线 了', maintenance: true })
    expect(parseSettingsPatch({ 'announcement.en': ` ${'x'.repeat(200)}\n\n` })).toEqual({ 'announcement.en': 'x'.repeat(200) })
  })

  it('邀请奖励的上限跟随 site.ts：site.ts 关闭邀请时只能是 0', () => {
    if (site.referralRewardCredits > 0) expect(parseSettingsPatch({ referralRewardCredits: 1000 })).toEqual({ referralRewardCredits: 1000 })
    else expect(invalid({ referralRewardCredits: 1 })).toContain('邀请奖励积分')
  })
})

describe('存值合并', () => {
  it('没有存值时取默认；合法覆盖保留，已删除字段忽略', () => {
    expect(mergeSettings({})).toEqual(DEFAULT_SETTINGS)
    expect(DEFAULT_SETTINGS.signupBonusCredits).toBe(site.signupBonusCredits)
    expect(mergeSettings({ signupBonusValidDays: 7, maintenance: true, removedField: true, 'announcement.en': 'Hi' }))
      .toEqual({ ...DEFAULT_SETTINGS, signupBonusValidDays: 7, maintenance: true, 'announcement.en': 'Hi' })
  })

  it.each([
    ['maintenance', 'PRIVATE_VALUE', 'expected boolean'],
    ['signupBonusCredits', 'PRIVATE_VALUE', 'expected bounded integer'],
    ['signupBonusCredits', 5000, 'expected bounded integer'],
    ['signupBonusCredits', 1.5, 'expected bounded integer'],
    ['signupBonusValidDays', -1, 'expected bounded integer'],
    ['generationDailyCap', 1_000_001, 'expected bounded integer'],
    ['paymentProvider', 'PRIVATE_VALUE', 'unsupported option'],
    ['announcement.en', 'PRIVATE_VALUE'.repeat(30), 'expected bounded text'],
    ['announcement.zh', null, 'expected bounded text'],
  ])('已知存值 %s 非法明确报键与固定原因，不回退默认', (key, value, reason) => {
    expect(() => mergeSettings({ [key]: value })).toThrow(`Invalid stored setting ${key}: ${reason}`)
    try { mergeSettings({ [key]: value }) } catch (error) {
      expect(error).not.toHaveProperty('cause')
      expect(String(error)).not.toContain('PRIVATE_VALUE')
    }
  })

  it.each([null, [], false, 0, '', 'PRIVATE_VALUE', undefined])('存值集合必须是对象，拒绝 %j', value => {
    expect(() => mergeSettings(value)).toThrow('Invalid stored settings: expected object')
  })
})

describe('读取与每日上限（SQLite）', () => {
  let sqlite: DatabaseSync
  let db: D1Database
  let kv: ReturnType<typeof kvShim>
  let seq = 0

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    // 只测计数，不建用户
    sqlite.exec('PRAGMA foreign_keys = OFF')
    db = d1Shim(sqlite) as unknown as D1Database
    kv = kvShim()
  })

  afterEach(() => { sqlite.close(); vi.restoreAllMocks() })

  const env = () => ({ DB: db, KV: kv }) as unknown as Env
  const store = (key: string, raw: string) => sqlite.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, '2026-01-01')`).run(key, raw)
  const generation = (createdAt: string) => {
    const id = `gen_${++seq}`
    return db
      .prepare(
        `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, provider, created_at, updated_at)
         VALUES (?, 'u', 't', 'd', 5, 1, 'up', 'mock', ?, ?)`,
      )
      .bind(id, createdAt, createdAt)
  }
  const run = (statements: D1PreparedStatement[]) => db.batch(statements as unknown as Stmt[] as unknown as D1PreparedStatement[])

  it('KV 未命中时读 D1 并写回缓存；缓存期内改 D1 不生效，清缓存后生效；已删除坏字段忽略', async () => {
    store('signupBonusCredits', '3')
    store('removedField', '{PRIVATE_VALUE')
    expect((await getSettings(env())).signupBonusCredits).toBe(3)
    expect(JSON.parse(kv.store.get('settings:v2:initial')!)).toEqual({ signupBonusCredits: 3 })

    sqlite.prepare(`UPDATE settings SET value = '9' WHERE key = 'signupBonusCredits'`).run()
    expect((await getSettings(env())).signupBonusCredits).toBe(3)
    kv.store.clear()
    const fresh = await getSettings(env())
    expect(fresh.signupBonusCredits).toBe(9)
    expect(fresh.signupBonusValidDays).toBe(site.signupBonusValidDays)
  })

  it('版本变化读取新设置，不读取旧v1或前版缓存；Workers使用明确60秒源TTL', async () => {
    kv.store.set('settings:v1', '{"maintenance":false}')
    kv.store.set('settings:v2:initial', '{"maintenance":false}')
    store('maintenance', 'true')
    sqlite.prepare("UPDATE settings_state SET revision='fresh' WHERE id=1").run()
    const get = vi.spyOn(kv, 'get')
    const put = vi.spyOn(kv, 'put')
    expect((await getSettings(env())).maintenance).toBe(true)
    expect(get).toHaveBeenCalledWith('settings:v2:fresh', { type: 'text', cacheTtl: 60 })
    expect(put).toHaveBeenCalledWith('settings:v2:fresh', '{"maintenance":true}', { expirationTtl: 60 })
    expect(kv.store.get('settings:v1')).toBe('{"maintenance":false}')
  })

  it('已知键坏JSON报安全固定原因，不包含解析原值或cause且不写缓存', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store('signupBonusValidDays', '{"PRIVATE_VALUE":')
    let caught: unknown
    try { await getSettings(env()) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('Invalid stored setting signupBonusValidDays: invalid JSON')
    expect(caught).not.toHaveProperty('cause')
    expect(String((caught as Error).stack)).not.toContain('PRIVATE_VALUE')
    expect(warn).not.toHaveBeenCalled()
    expect(kv.store.size).toBe(0)
  })

  it.each([['maintenance', '1'], ['signupBonusCredits', '1001'], ['paymentProvider', '"PRIVATE_VALUE"']])(
    '数据库已知键 %s 非法不回退，也不污染缓存', async (key, raw) => {
      store(key, raw)
      await expect(getSettings(env())).rejects.toThrow(`Invalid stored setting ${key}:`)
      expect(kv.store.size).toBe(0)
    },
  )

  it.each(['[]', 'false', '0', '""', '"PRIVATE_VALUE"'])('非对象缓存 %s 不是未命中', async raw => {
    kv.store.set('settings:v2:initial', raw)
    store('maintenance', 'true')
    await expect(getSettings(env())).rejects.toThrow('Invalid stored settings: expected object')
    expect(kv.store.get('settings:v2:initial')).toBe(raw)
  })

  it('缓存已知坏值和字面null拒绝；真正缺失才读取数据库默认', async () => {
    kv.store.set('settings:v2:initial', '{"maintenance":"PRIVATE_VALUE"}')
    await expect(getSettings(env())).rejects.toThrow('Invalid stored setting maintenance: expected boolean')
    kv.store.set('settings:v2:initial', 'null')
    await expect(getSettings(env())).rejects.toThrow('Invalid stored settings: expected object')
    kv.store.clear()
    expect(await getSettings(env())).toEqual(DEFAULT_SETTINGS)
    expect(kv.store.get('settings:v2:initial')).toBe('{}')
  })

  it('缓存坏JSON仅报告固定安全原因，不附解析异常或原值', async () => {
    kv.store.set('settings:v2:initial', '{"PRIVATE_VALUE":')
    let caught: unknown
    try { await getSettings(env()) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('Invalid stored settings cache: invalid JSON')
    expect(caught).not.toHaveProperty('cause')
    expect(String((caught as Error).stack)).not.toContain('PRIVATE_VALUE')
    expect(kv.store.get('settings:v2:initial')).toBe('{"PRIVATE_VALUE":')
  })

  it('未知数据库或缓存故障保留原对象和堆栈', async () => {
    const readFailure = new Error('Cache transport failed')
    vi.spyOn(kv, 'get').mockRejectedValueOnce(readFailure)
    await expect(getSettings(env())).rejects.toBe(readFailure)
    const writeFailure = new Error('Cache write failed')
    vi.spyOn(kv, 'put').mockRejectedValueOnce(writeFailure)
    await expect(getSettings(env())).rejects.toBe(writeFailure)
    const databaseFailure = new Error('Database read failed')
    vi.spyOn(db, 'prepare').mockImplementationOnce(() => { throw databaseFailure })
    await expect(getSettings(env())).rejects.toBe(databaseFailure)
    sqlite.exec('ALTER TABLE settings RENAME TO unavailable_settings')
    await expect(getSettings(env())).rejects.toThrow('no such table: settings')
  })

  it('每日上限按 UTC 自然日计数；超出时整个 batch 回滚，昨天的不算', async () => {
    const now = '2026-10-21T23:59:00.000Z'
    await run([generation('2026-10-20T23:59:59.999Z')])
    await run([generation('2026-10-21T00:00:00.000Z')])
    expect(await generationsToday(db, now)).toBe(1)

    await run([generation(now), ...dailyCapGuard(db, 2, now)])
    expect(await generationsToday(db, now)).toBe(2)
    await expect(run([generation(now), ...dailyCapGuard(db, 2, now)])).rejects.toThrow(/CHECK constraint/)
    expect(await generationsToday(db, now)).toBe(2)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_guard').get()).toEqual({ n: 0 })

    expect(dailyCapGuard(db, 0, now)).toEqual([])
    await run([generation(now)])
    expect(await generationsToday(db, now)).toBe(3)
  })
})

describe('后台切换收款渠道', () => {
  const products = JSON.stringify(Object.fromEntries([...site.packages, ...sellingPlans].map((pack) => [pack.id, `prod_${pack.id}`])))
  const env = (vars: Record<string, string>) => ({ APP_ENV: 'production', PAYMENT_PROVIDER: 'dodo', ...vars }) as unknown as Env

  it('只看目标支付商自己的配置：密钥、商品 ID 齐全才放行，问题说明里不含密钥值', () => {
    const ready = env({ WAFFO_MERCHANT_ID: 'MER_x', WAFFO_PRIVATE_KEY: 'secret-value', WAFFO_PRODUCTS: products, WAFFO_STORE_ID: 'STO_x', WAFFO_ENVIRONMENT: 'prod' })
    expect(paymentProviderProblems(ready, 'waffo')).toEqual([])
    // 当前 PAYMENT_PROVIDER（dodo）缺密钥不影响切到 waffo
    const noProducts = paymentProviderProblems(env({ WAFFO_MERCHANT_ID: 'MER_x', WAFFO_PRIVATE_KEY: 'secret-value', WAFFO_PRODUCTS: '{}' }), 'waffo')
    expect(noProducts.join()).toContain('WAFFO_PRODUCTS')
    expect(noProducts.join()).not.toContain('secret-value')
    expect(paymentProviderProblems(env({ STRIPE_PRODUCTS: products }), 'stripe').join()).toContain('STRIPE_SECRET_KEY')
    // Key 模式和环境不一致（live 环境配了 test Key）也拦下
    const mismatch = env({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', STRIPE_PRODUCTS: products, STRIPE_ENVIRONMENT: 'live' })
    expect(paymentProviderProblems(mismatch, 'stripe').join()).toContain('test 模式')
  })

  it('覆盖值优先于 PAYMENT_PROVIDER；空值跟随部署配置；生产环境不接受 mock', () => {
    expect(activePaymentProviderId(env({}), 'waffo')).toBe('waffo')
    expect(activePaymentProviderId(env({}), '')).toBe('dodo')
    expect(() => activePaymentProviderId(env({}), 'mock')).toThrow(ApiError)
    expect(parseSettingsPatch({ paymentProvider: 'stripe' })).toEqual({ paymentProvider: 'stripe' })
    expect(invalid({ paymentProvider: 'mock' })).toContain('收款渠道')
    expect(invalid({ paymentProvider: 'paypal' })).toContain('收款渠道')
  })
})
