export type SiteOptions = Partial<Record<'domain' | 'keyword' | 'slug' | 'name' | 'brand' | 'logo' | 'email' | 'platform' | 'date' | 'keywords', string>> & { write?: boolean; strictResources?: boolean }
import { renameDefaultStyle, configureResources, configureStaticSiteName } from './site-config-edit.ts'
import { existsSync as exists, readFileSync as read, rmSync as remove, writeFileSync as writeFile } from 'node:fs'
import { resolve } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'

// 只读取目标目录的配置；数据 URL 避免模块缓存导致同一进程复用旧站点配置。
export async function configureSite(directory: string, options: SiteOptions = {}): Promise<{
  changes: string[]
  output: string
  brand: string
  keyword: string
  domain: string
  name: string
  slug: string
}> {
  const path = (file: string) => resolve(directory, file)
  const readFileSync = (file: string, encoding: BufferEncoding) => read(path(file), encoding)
  const existsSync = (file: string) => exists(path(file))
  const writeFileSync = (file: string, value: string) => writeFile(path(file), value)
  const rmSync = (file: string) => remove(path(file))
  const source = stripTypeScriptTypes(readFileSync('src/config/site.ts', 'utf8'))
  const { site }: { site: typeof import("../src/config/site.ts").site } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  const lines: string[] = []
  const log = (line: string) => lines.push(line)
  type OptionName = keyof Omit<SiteOptions, "write" | "strictResources">
  function arg(name: OptionName, fallback: string): string
  function arg(name: OptionName): string | undefined
  function arg(name: OptionName, fallback?: string) { return options[name] ?? fallback }
  const write = options.write === true

  const keyword = arg('keyword')?.trim()
  const domain = arg('domain')
    ?.trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .toLowerCase()
  if (!keyword || !domain) {
    throw new Error('用法：node scripts/new-site.ts --keyword "Moon Hop" --domain moonhop.ai [--write]')
  }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error(`--domain 不像正式域名：${domain}`)

  const kebab = (value: string) =>
    value
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
  const slug = arg('slug', kebab(keyword))
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new Error(`slug 只能是小写字母、数字和短横线：${slug}（中文关键词请用 --slug 指定）`)
  const name = arg('name', slug)
  if (options.strictResources && (name.length > 57 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))) throw new Error('--name 仅含小写字母、数字和短横线，最长57字符')
  const brand = arg('brand', `${keyword} AI`)
  const logo = arg(
    'logo',
    keyword
      .split(/\s+/)
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase(),
  )
  const email = arg('email', `support@${domain}`)
  const platform = arg('platform', site.trendPlatform)
  const date = arg('date', new Date().toISOString().slice(0, 10))
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date 需为 YYYY-MM-DD：${date}`)
  const extraKeywords = (arg('keywords', '') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const secondaryKeywords = [...new Set([`${keyword} AI`, `${keyword} video`, `${keyword} trend`, ...extraKeywords])]
  const templateId = `${slug}-v1`
  const articles = { trend: `${slug}-ai-trend`, howTo: `how-to-make-${slug}-ai-video` }

  // 字符串字面量必须保留用户输入，并转义会破坏 TypeScript 源码的换行字符。
  const q = (value: unknown) => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}'`
  const changes: string[] = []

  // 每条替换必须恰好命中一次，模板结构变了就直接报错，而不是悄悄漏改
  function replaceOnce(source: string, file: string, label: string, pattern: RegExp, replacement: string | ((...args: string[]) => string)) {
    const matches = source.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))
    if (!matches || matches.length !== 1) throw new Error(`${file}: "${label}" 应命中 1 处，实际 ${matches?.length ?? 0} 处`)
    const next = source.replace(pattern, replacement as (...args: string[]) => string)
    if (next !== source) changes.push(`${file}  ${label}`)
    return next
  }

  // ---------- src/config/site.ts ----------
  const siteFile = 'src/config/site.ts'
  let siteSrc = readFileSync(siteFile, 'utf8')
  const topLevel = { keyword, brandName: brand, logoMark: logo, domain, supportEmail: email, trendPlatform: platform }
  for (const [key, value] of Object.entries(topLevel)) {
    siteSrc = replaceOnce(siteSrc, siteFile, `${key} = ${value}`, new RegExp(`(\\n  ${key}: )'(?:[^'\\\\]|\\\\.)*'`), (_, prefix) => `${prefix}${q(value)}`)
  }
  // 默认风格 id 同时出现在 styles[0].id 和 styles[0].sources 里（多风格站点只换第一个，其余风格按需手改）
  const oldTemplateId = site.styles[0].id
  const contentUpdates = new Map()
  if (oldTemplateId !== templateId) {
    siteSrc = renameDefaultStyle(siteSrc, oldTemplateId, templateId)
    changes.push(`${siteFile}  默认风格 id 与源视频 → ${templateId}`)
    // 风格标识是配置与文案的关联键；只改 styles 记录的键，保留名称、介绍和其他风格。
    const escapedId = oldTemplateId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const file of ['src/content/en.ts', 'src/content/zh.ts']) {
      const content = readFileSync(file, 'utf8')
      const updated = replaceOnce(content, file, 'styles 默认风格记录', /(^[ \t]*const styles: Record<StyleId, StyleCopy> = \{)([\s\S]*?)(\n {2}\})/m, (_, prefix, record, suffix) => {
        const keys = replaceOnce(record, file, `styles 默认风格键 ${oldTemplateId}`, new RegExp(`(^[ \t]*)'${escapedId}':`, 'm'), (_, indent) => `${indent}${q(templateId)}:`)
        return `${prefix}${keys}${suffix}`
      })
      contentUpdates.set(file, updated)
    }
  }
  for (const [key, articleSlug] of Object.entries(articles)) {
    siteSrc = replaceOnce(siteSrc, siteFile, `articles[${key}].slug = ${articleSlug}`, new RegExp(`(\\{ key: '${key}', slug: )'[^']*'`), (_, prefix) => `${prefix}${q(articleSlug)}`)
  }
  // 文章日期与站点日期一起重置（新站的文章从上线日算起）
  let articleDates = 0
  siteSrc = siteSrc.replace(/(\{ key: '\w+', slug: '[^']*', publishedAt: )'[^']*'(, updatedAt: )'[^']*'/g, (_, a, b) => {
    articleDates++
    return `${a}${q(date)}${b}${q(date)}`
  })
  if (articleDates !== site.articles.length) throw new Error(`${siteFile}: 文章日期应命中 ${site.articles.length} 处，实际 ${articleDates} 处`)
  changes.push(`${siteFile}  ${articleDates} 篇文章的 publishedAt/updatedAt = ${date}`)
  // 模板自带 trend/howTo 两篇；之后为旧词加的文章不能直接带到新站
  const extraArticles = site.articles.filter((a) => !(a.key in articles)).map((a) => a.key)
  siteSrc = replaceOnce(
    siteSrc,
    siteFile,
    `seo.secondaryKeywords = ${secondaryKeywords.join(' / ')}`,
    /(\n {4}secondaryKeywords: )\[[^\]]*\]/,
    (_, prefix) => `${prefix}[${secondaryKeywords.map(q).join(', ')}]`,
  )
  for (const key of ['publishedAt', 'updatedAt']) {
    siteSrc = replaceOnce(siteSrc, siteFile, `seo.${key} = ${date}`, new RegExp(`(\\n    ${key}: )'[^']*'`), (_, prefix) => `${prefix}${q(date)}`)
  }
  // 以下属于旧站的身份信息，新站必须重新申请
  for (const key of ['googleVerification', 'bingVerification', 'indexNowKey', 'ga4Id', 'googleTagId', 'clarityId', 'cfBeaconToken', 'umamiWebsiteId', 'umamiScriptUrl']) {
    siteSrc = replaceOnce(siteSrc, siteFile, `${key} 清空`, new RegExp(`(\\n    ${key}: )'[^']*'`), `$1''`)
  }
  siteSrc = replaceOnce(siteSrc, siteFile, 'seo.sameAs 清空', /(\n {4}sameAs: )\[[^\]]*\]/, '$1[]')

  // ---------- wrangler.jsonc ----------
  const staticWranglerFile = 'wrangler.jsonc'
  const staticBefore = readFileSync(staticWranglerFile, 'utf8')
  const staticWrangler = configureStaticSiteName(staticBefore, name)
  if (staticBefore !== staticWrangler) changes.push(`${staticWranglerFile}  静态 Worker 名称 → ${name}-site`)
  const wranglerFile = 'wrangler.backend.jsonc'
  let wrangler = readFileSync(wranglerFile, 'utf8')
  const beforeResources = wrangler
  wrangler = configureResources(wrangler, name, domain)
  if (wrangler !== beforeResources) changes.push(`${wranglerFile}  更新项目资源名、重置 DB/KV id 与发件地址`)
  // 模板自身的 workers.dev 预发配置，资源名属于模板，新站点不能沿用
  const stagingFile = 'wrangler.staging.jsonc'
  const removeStaging = existsSync(stagingFile)
  if (removeStaging) changes.push(`${stagingFile}  删除（模板自身的预发配置）`)

  // ---------- package.json ----------
  const pkgFile = 'package.json'
  let pkg = readFileSync(pkgFile, 'utf8')
  pkg = replaceOnce(pkg, pkgFile, `name = ${name}`, /(\n {2}"name": )"[^"]*"/, (_, prefix) => `${prefix}"${name}"`)

  // ---------- 输出 ----------
  log(`新站：${brand}（关键词 "${keyword}"）→ https://${domain}\n`)
  log(changes.length ? changes.map((c) => `  · ${c}`).join('\n') : '  （没有需要修改的字段）')

  // 文案里写死的旧关键词（应改成 ${k} 变量或重写）
  const oldKeyword = site.keyword
  const hardcoded: string[] = []
  if (oldKeyword !== keyword) {
    for (const file of ['src/content/en.ts', 'src/content/zh.ts']) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (line.includes(oldKeyword)) hardcoded.push(`${file}:${i + 1}`)
        })
    }
  }
  const sourceFiles = Object.values(site.styles[0].sources).map((file) => `seed/templates/${file.split(oldTemplateId).join(templateId)}`)
  const missingSources = sourceFiles
    .filter((file) => !existsSync(file))

  // 所有读取和匹配通过后才允许写入，准备失败不留下局部配置。
  if (write) {
    writeFileSync(siteFile, siteSrc)
    writeFileSync(staticWranglerFile, staticWrangler)
    writeFileSync(wranglerFile, wrangler)
    writeFileSync(pkgFile, pkg)
    for (const [file, content] of contentUpdates) writeFileSync(file, content)
    if (removeStaging) rmSync(stagingFile)
    log('\n已写入。')
  } else {
    log('\n仅预览，加 --write 写入。')
  }


  log(`
接下来必须人工完成：
1. 默认风格的双语记录键已同步；名称、介绍和正文仍需人工重写。重写趋势专属文案（只换关键词会被判定为模板站）：src/content/en.ts 与 zh.ts 的 hero、whatIs、ideas、faq、guides、articles.trend、articles.howTo。
   首页正文要自然覆盖长尾词：${secondaryKeywords.join('、')}${hardcoded.length ? `\n   写死旧关键词 "${oldKeyword}" 的行：${hardcoded.join(', ')}` : ''}${extraArticles.length ? `\n   旧站的其他文章（${extraArticles.join('、')}）：重写，或从 site.articles 和两份文案里删掉` : ''}
2. 换素材：public/demo/*（自有或已授权，并在 site.styles[].examples.*.credit 写来源）、public/og.png（1200×630）、public/favicon.svg。
   生成用源视频${missingSources.length ? `（缺 ${missingSources.length} 个）` : ''}：${sourceFiles.join('、')}
3. 可选完整应用的 Cloudflare 资源（把 database_id、KV id 写回 wrangler.backend.jsonc）：
   pnpm exec wrangler d1 create ${name}
   pnpm exec wrangler r2 bucket create ${name}-media
   pnpm exec wrangler kv namespace create ${name}-kv
   pnpm exec wrangler queues create ${name}-jobs && pnpm exec wrangler queues create ${name}-jobs-dlq
   pnpm exec wrangler r2 bucket lifecycle add ${name}-media expire-uploads uploads/ --expire-days 8
   pnpm exec wrangler r2 bucket lifecycle add ${name}-media expire-outputs outputs/ --expire-days 31
4. 完整应用 wrangler.backend.jsonc vars：APP_ENV=production、SITE_URL=https://${domain}、PAYMENT_PROVIDER、VIDEO_PROVIDER、
   MODERATION_PROVIDER=openai（生产禁止 mock，否则上传一律 503）、TURNSTILE_SITE_KEY、ADMIN_EMAILS、GOOGLE_CLIENT_ID。
   密钥：除支付与视频密钥外，再 secret put OPENAI_API_KEY、TURNSTILE_SECRET_KEY。
   交易邮件：Dashboard → Compute > Email Service → Onboard Domain 添加 ${domain}（DNS 须托管在 Cloudflare）；
   发给任意收件人需 Workers Paid。EMAIL_FROM 已改为 noreply@${domain}；ADMIN_EMAILS 同时接收举报、留言提醒和系统告警。
5. 支付商品：node scripts/waffo-setup.ts --store STO_xxx --apply（先 test 店铺跑通再建 prod），把输出写进 WAFFO_PRODUCTS；webhook 指向 https://${domain}/api/webhooks/waffo。
6. 本地验证：pnpm lint && pnpm check && pnpm test && pnpm build；文案改动另跑 pnpm seo:check；浏览器验收按明确需求单独执行；完整应用部署前 pnpm run doctor（pnpm run deploy:backend 会先跑）
7. 上线后：pnpm seo:check --base https://${domain} --production；Search Console 与 Bing Webmaster 验证并提交 https://${domain}/sitemap.xml；
   如配置了 site.seo.indexNowKey：pnpm seo:indexnow --submit`)
  return { changes, output: lines.join('\n'), brand, keyword, domain, name, slug }
}

// 兼容旧 CLI 的宽松参数读取；品牌默认值继续由共享配置器保留。
export function legacyOptions(args: string[]): SiteOptions {
  const options: SiteOptions = { write: args.includes('--write') }
  for (const key of ['keyword', 'domain', 'slug', 'name', 'brand', 'logo', 'email', 'platform', 'date', 'keywords']) {
    const index = args.indexOf(`--${key}`)
    if (index >= 0 && args[index + 1] && !args[index + 1].startsWith('--')) options[key as keyof Omit<SiteOptions, "write" | "strictResources">] = args[index + 1]
  }
  return options
}
