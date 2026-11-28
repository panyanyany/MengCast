import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu
const recordName = /^[a-z][a-z0-9._-]{0,79}$/u
const jsonPath = /^[a-zA-Z][a-zA-Z0-9]*(?:\[\d{1,3}\]|\.[a-zA-Z][a-zA-Z0-9]*)*$/u
const maxRead = 2 * 1024 * 1024
const legacyStages = new Set(['analysis', 'search', 'source', 'planning', 'collect', 'save', 'generate', 'voice', 'shot', 'compose', 'preview'])
const legacyResults = new Set(['started', 'received', 'finished', 'failed', 'success', 'retry', 'partial', 'invalid-response', 'http-error', 'request-failed', 'no-stories-selected'])

/** 只接受草稿编号或本工作台的链接。链接仅用于提取编号，不发起网络请求。 */
function draftId(input: string) {
  if (uuid.test(input)) return input.toLowerCase()
  const url = URL.parse(input)
  if (!url || url.username || url.password) return
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && ['http:', 'https:'].includes(url.protocol)
  if (!local && (!process.env.MENGCAST_WORKBENCH_ORIGIN || url.origin !== process.env.MENGCAST_WORKBENCH_ORIGIN)) return
  const match = /^\/episodes\/([^/]+)\/?$/u.exec(url.pathname)
  if (match && uuid.test(match[1])) return match[1].toLowerCase()
}

/** 读取最后一段完整日志行，容许旧文件缺失或截断，不暴露文件错误内容。 */
async function readRecords(path: string) {
  try {
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      const start = Math.max(0, size - maxRead)
      const data = Buffer.alloc(size - start)
      const { bytesRead } = await file.read(data, 0, data.length, start)
      const lines = data.toString('utf8', 0, bytesRead).split('\n')
      return (start ? lines.slice(1) : lines).flatMap(line => {
        try {
          const row: unknown = JSON.parse(line)
          if (row !== null && typeof row === 'object' && !Array.isArray(row)) return [row as Record<string, unknown>]
        } catch { /* 跳过未写完或无法解析的行。 */ }
        return []
      })
    } finally {
      await file.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** 输出仅取协议字段；旧日志的异常原因、请求内容和响应没有输出入口。 */
function describe(row: Record<string, unknown>, legacy = false) {
  const token = (value: unknown) => typeof value === 'string' && recordName.test(value) ? value : undefined
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  const time = typeof row.time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(row.time) ? row.time : undefined
  if (legacy) {
    const stage = typeof row.stage === 'string' && legacyStages.has(row.stage) ? row.stage : undefined
    const result = typeof row.result === 'string' && legacyResults.has(row.result) ? row.result : undefined
    const checked = stage === 'source' && result === 'finished' ? count(row.accepted) : undefined
    return [time, token(row.event), stage, result, checked !== undefined && '已核验原文 ' + checked].filter(Boolean).join(' · ')
  }
  const field = typeof row.field === 'string' && row.field.length <= 120 && jsonPath.test(row.field) ? row.field : undefined
  const status = count(row.status)
  const attempt = count(row.attempt)
  const elapsed = count(row.elapsedMs)
  const checked = count(row.checked)
  const retained = count(row.retained)
  const step = typeof row.stepId === 'string' && uuid.test(row.stepId) ? row.stepId : undefined
  const ids = Array.isArray(row.allowedIds) ? row.allowedIds.filter(id => typeof id === 'string' &&
    (/^(?:[sel]\d{1,4}|s[1-8]-v[1-4]|[a-f0-9]{24})$/u.test(id) || uuid.test(id))).slice(0, 24) : []
  const measurements = ([
    ['候选数', row.candidates], ['采用数', row.accepted], ['字节数', row.bytes], ['字节上限', row.limitBytes],
    ['序号', row.index], ['画面序号', row.visualIndex],
  ] as const).flatMap(([label, value]) => {
    const measurement = count(value)
    return measurement === undefined ? [] : [label + ' ' + measurement]
  })
  const sizeSource = row.sizeSource === 'read' || row.sizeSource === 'declared' ? row.sizeSource : undefined
  return [time, token(row.event), step, token(row.operation), token(row.phase),
    token(row.action), token(row.result), token(row.outcome), token(row.code), field,
    ids.length && '允许的编号 ' + ids.join(', '), token(row.provider),
    status !== undefined && 'HTTP ' + status, attempt !== undefined && '第 ' + attempt + ' 次',
    elapsed !== undefined && elapsed + ' ms', checked !== undefined && '已核验原文 ' + checked,
    retained !== undefined && '保留镜头 ' + retained, ...measurements, sizeSource].filter(Boolean).join(' · ')
}

/** 逆序找最近的指定事件，避免为轮转日志再次分配数组。 */
function lastEvent(rows: Record<string, unknown>[], event: string) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].event === event) return rows[index]
  }
}

/** 按草稿打印最近一次运行，指定运行编号时可查看轮转文件中的历史。 */
async function report(args: string[]) {
  const [input, requestedRun] = args
  const id = input && draftId(input)
  if (!id || (requestedRun && !uuid.test(requestedRun)) || args.length > 2) {
    throw new Error('用法 node scripts/mengcast-diagnostic-report.ts <草稿编号或链接> [运行编号]')
  }
  const directory = resolve(process.env.MENGCAST_WORKBENCH_DIR || '.local/mengcast-workbench', 'episodes', id)
  const [rotated, current] = await Promise.all(['workbench.log.1', 'workbench.log'].map(name => readRecords(join(directory, name))))
  const rows = [...rotated, ...current]
  const structured = rows.filter(row => row.schemaVersion === 1 && row.draftId === id && typeof row.runId === 'string' && uuid.test(row.runId))
  const recent = lastEvent(structured, 'operation.started') ?? structured.at(-1)
  const run = requestedRun?.toLowerCase() ?? (recent?.runId as string | undefined)
  if (!run) {
    const knownEvents = new Set(['topic.collection', 'episode.stage', 'episode.failed', 'episode.done', 'editorial.provider'])
    const history = rows.filter(row => row.schemaVersion === undefined && typeof row.event === 'string' && knownEvents.has(row.event)).slice(-16)
    if (!history.length) throw new Error('未找到这期草稿的运行记录。')
    console.log('草稿 ' + id + '\n旧版记录 · 未记录运行编号或详细原因')
    for (const row of history) console.log(describe(row, true))
    return
  }
  const events = structured.filter(row => row.runId === run)
  if (!events.length) throw new Error('保留的日志中未找到该运行。')
  const final = lastEvent(events, 'operation.finished')
  const version = (final ?? events.at(-1))?.version
  console.log('草稿 ' + id + '\n运行 ' + run)
  if (typeof version === 'string' && /^(?:[a-f0-9]{7,64}|unknown)$/u.test(version)) console.log('版本 ' + version)
  if (final) console.log('运行摘要 · ' + describe(final))
  for (const row of events) if (row !== final) console.log(describe(row))
}

await report(process.argv.slice(2)).catch(error => {
  const allowed = ['用法 ', '未找到', '保留的日志中未找到']
  console.error(error instanceof Error && allowed.some(prefix => error.message.startsWith(prefix)) ? error.message : '无法读取工作台诊断日志。')
  process.exitCode = 1
})
