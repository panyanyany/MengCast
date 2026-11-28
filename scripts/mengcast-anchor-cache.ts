import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'

export const anchorCacheLimit = 50

export type AnchorCacheKeyInput = {
  cacheDir: string
  assetsDir: string
  speaker: 'cat' | 'dog'
  topic?: string
  text: string
  voiceProfile: string
  speechSpeed: number
  provider: 'kie' | 'h3'
}

/** 统计共享主播缓存目录内的段数与总字节数，仅计入有效 MP4 文件。 */
export async function readAnchorCacheStats(cacheDir: string) {
  const entries = await readdir(cacheDir).catch(() => [])
  let count = 0
  let bytes = 0
  for (const name of entries) {
    if (!name.endsWith('.mp4')) continue
    const info = await stat(join(cacheDir, name)).catch(() => undefined)
    if (info?.isFile() && info.size > 0) {
      count++
      bytes += info.size
    }
  }
  return { count, bytes }
}

/** 仅删除共享主播缓存目录下的 MP4 文件，不触碰任何草稿目录与已有成片。 */
export async function clearAnchorCache(cacheDir: string) {
  const entries = await readdir(cacheDir).catch(() => [])
  let cleared = 0
  let bytes = 0
  for (const name of entries) {
    if (!name.endsWith('.mp4')) continue
    const target = join(cacheDir, name)
    const info = await stat(target).catch(() => undefined)
    if (!info?.isFile()) continue
    await rm(target, { force: true })
    cleared++
    bytes += info.size
  }
  return { cleared, bytes }
}

/** 按最近使用时间自动保留最近 50 段共享主播缓存，超出部分淘汰最旧文件。 */
export async function pruneAnchorCache(cacheDir: string, limit = anchorCacheLimit) {
  const entries = await readdir(cacheDir).catch(() => [])
  const files: { path: string; mtimeMs: number }[] = []
  for (const name of entries) {
    if (!name.endsWith('.mp4')) continue
    const target = join(cacheDir, name)
    const info = await stat(target).catch(() => undefined)
    if (info?.isFile()) files.push({ path: target, mtimeMs: info.mtimeMs })
  }
  if (files.length <= limit) return
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const stale of files.slice(limit)) {
    await rm(stale.path, { force: true }).catch(() => undefined)
  }
}

/** 按主播、参考图内容、题材/栏目、台词、配音指纹、语速与视频模型隔离缓存键，任一项变化绝不串台。 */
export async function resolveAnchorCachePath(input: AnchorCacheKeyInput) {
  const imagePath = join(input.assetsDir, input.speaker === 'dog' ? 'dog.jpg' : 'cat.jpg')
  const imageBytes = await readFile(imagePath).catch(() => Buffer.alloc(0))
  const imageHash = createHash('sha256').update(imageBytes).digest('hex').slice(0, 16)
  const topicScope = (input.topic ?? '').normalize('NFKC').trim().toLowerCase() || 'default'
  const key = createHash('sha256')
    .update(JSON.stringify([
      input.speaker, imageHash, topicScope, input.text.trim(),
      input.voiceProfile, String(input.speechSpeed), input.provider,
    ]))
    .digest('hex')
    .slice(0, 24)
  return join(input.cacheDir, `${key}.mp4`)
}

/** 命中共享缓存时复制到当前草稿目录并刷新缓存访问时间以维持 LRU 顺序。 */
export async function reuseAnchorCache(cacheFile: string, destinationPath: string) {
  const cached = await stat(cacheFile).then(info => info.isFile() && info.size > 0, () => false)
  if (!cached) return false
  await copyFile(cacheFile, destinationPath)
  const now = new Date()
  await utimes(cacheFile, now, now).catch(() => undefined)
  return true
}

/** 原子写入共享主播缓存并执行容量淘汰；失败时清理临时文件。 */
export async function saveAnchorCache(sourcePath: string, cacheFile: string, cacheDir: string) {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  const tmp = cacheFile + '.' + randomUUID()
  try {
    await copyFile(sourcePath, tmp)
    await rename(tmp, cacheFile)
    await pruneAnchorCache(cacheDir)
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}
