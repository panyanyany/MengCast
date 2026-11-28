#!/usr/bin/env node
// 上新词脚手架：在复制出来的新项目里运行，一次改好 site.ts / wrangler.jsonc / package.json 里与词相关的字段，
// 再列出必须人工完成的文案、素材、Cloudflare 资源和支付商品清单。默认只打印计划，加 --write 才写文件。
//
//   node scripts/new-site.ts --keyword "Moon Hop" --domain moonhop.ai
//   node scripts/new-site.ts --keyword "Moon Hop" --domain moonhop.ai --keywords "AI dance video,Moon Hop filter" --write
//
// 可选：--brand（默认 "<keyword> AI"）--logo（默认首字母）--slug（默认 keyword 的 kebab-case）
//       --name（Worker 与 D1/R2/Queue 前缀，默认 slug）--email（默认 support@<domain>）
//       --platform（默认不变）--date（站点与文章的 publishedAt/updatedAt，默认今天）
import { configureSite, legacyOptions } from './new-site-core.ts'

// 保留旧命令的预览默认值和品牌规则；创建项目入口显式传入品牌。
try {
  console.log((await configureSite(process.cwd(), legacyOptions(process.argv.slice(2)))).output)
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
