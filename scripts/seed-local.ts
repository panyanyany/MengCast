// 本地初始化：应用 D1 迁移 + 把 seed/templates/ 的模板源视频（和两步走用的首帧图）上传到本地 R2（templates/<文件名>）
// 用法：pnpm seed:local   （与 vite dev / wrangler dev 共享 .wrangler/state）
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bucket = readFileSync('wrangler.backend.jsonc', 'utf8').match(/"bucket_name":\s*"([^"]+)"/)?.[1]
if (!bucket) throw new Error('wrangler.backend.jsonc 中找不到 r2_buckets[].bucket_name')

// 直接调用项目内 Wrangler，避免另行下载工具，并兼容 Windows。
const WRANGLER_BIN = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))
const wrangler = (args: string[]) => execFileSync(process.execPath, [WRANGLER_BIN, ...args, '--config', 'wrangler.backend.jsonc'], { stdio: 'inherit' })

wrangler(['d1', 'migrations', 'apply', 'DB', '--local'])

const dir = join('seed', 'templates')
const TYPES: Record<string, string> = { '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.jpg': 'image/jpeg' }
for (const file of readdirSync(dir)) {
  const type = TYPES[file.slice(file.lastIndexOf('.'))]
  if (!type) continue
  wrangler(['r2', 'object', 'put', `${bucket}/templates/${file}`, '--file', join(dir, file), '--content-type', type, '--local'])
}
