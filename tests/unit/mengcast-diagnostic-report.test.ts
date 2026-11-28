import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('../../scripts/mengcast-diagnostic-report.ts', import.meta.url))
const draft = '31d49fcb-d94b-4352-ab42-c7441215adbe'
const oldRun = '47fc1c9e-ae0f-415d-8a60-6d4cd5d35a53'
const lastRun = 'ae113bbb-f847-4d78-860c-beedf7c095dc'

it('通过草稿链接读取最近运行，也可选择轮转文件内的旧运行，输出不包含响应和凭据', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mengcast-report-'))
  try {
    const dir = join(cwd, '.local/mengcast-workbench/episodes', draft)
    await mkdir(dir, { recursive: true })
    const base = { schemaVersion: 1, draftId: draft, operation: 'collect', phase: 'planning-final', response: 'hidden-payload', url: 'https://private.example/?token=secret', reason: 'hidden-message' }
    await writeFile(join(dir, 'workbench.log.1'), JSON.stringify({ ...base, time: '2026-11-27T12:00:00.000Z', runId: oldRun, event: 'operation.finished', outcome: 'failed', code: 'planning-source-invalid', field: 'stories[1].sourceId' }) + '\n')
    await writeFile(join(dir, 'workbench.log'), [
      { ...base, time: '2026-11-27T12:00:59.000Z', runId: lastRun, event: 'provider.attempt', action: 'x', result: 'failed', attempt: 2, status: 503 },
      { ...base, time: '2026-11-27T12:00:59.500Z', runId: lastRun, event: 'operation.step', result: 'rejected', candidates: 3, accepted: 0, bytes: 201, limitBytes: 200, sizeSource: 'read', index: 1, visualIndex: 0, allowedIds: ['s1', 'e12', 'l3', '5d20260951b7c3fbc100af45', 'hidden-identifier'] },
      { ...base, time: '2026-11-27T12:01:00.000Z', runId: lastRun, event: 'operation.finished', outcome: 'partial', checked: 10, retained: 2, elapsedMs: 2045 },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')

    const env = { ...process.env, MENGCAST_WORKBENCH_ORIGIN: 'https://studio.example.com' }
    const latest = await exec(process.execPath, [entry, 'https://studio.example.com/episodes/' + draft + '?lang=zh'], { cwd, env })
    expect(latest.stdout).toContain(lastRun)
    expect(latest.stdout).toContain('2045 ms')
    expect(latest.stdout).toContain('已核验原文 10')
    expect(latest.stdout).toContain('运行摘要 · ')
    expect(latest.stdout).toContain('partial')
    expect(latest.stdout).toContain('x · failed · HTTP 503 · 第 2 次')
    expect(latest.stdout).toContain('允许的编号 s1, e12, l3, 5d20260951b7c3fbc100af45')
    expect(latest.stdout).toContain('候选数 3 · 采用数 0 · 字节数 201 · 字节上限 200 · 序号 1 · 画面序号 0 · read')
    expect(latest.stdout).not.toContain(oldRun)
    expect(latest.stdout).not.toMatch(/hidden-|private\.example|token=/u)

    const earlier = await exec(process.execPath, [entry, draft, oldRun], { cwd })
    expect(earlier.stdout).toContain('planning-source-invalid')
    expect(earlier.stdout).toContain('stories[1].sourceId')
    await expect(exec(process.execPath, [entry, 'https://other.example/episodes/' + draft], { cwd })).rejects.toMatchObject({ code: 1 })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('旧草稿可查看已记录阶段，无法补回当时未记录的校验原因', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mengcast-report-'))
  try {
    const dir = join(cwd, '.local/mengcast-workbench/episodes', draft)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'workbench.log'), [
      { time: '2026-11-27T12:00:00.000Z', event: 'topic.collection', stage: 'source', result: 'finished', accepted: 10 },
      { time: '2026-11-27T12:01:00.000Z', event: 'episode.failed', stage: 'collect', reason: 'token=keep-private', result: 'key-like-string', provider: 'key-like-provider', field: 'PrivateValue' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')

    const result = await exec(process.execPath, [entry, draft], { cwd })
    expect(result.stdout).toContain('旧版记录')
    expect(result.stdout).toContain('未记录运行编号或详细原因')
    expect(result.stdout).toContain('已核验原文 10')
    expect(result.stdout).toContain('episode.failed')
    expect(result.stdout).not.toMatch(/keep-private|key-like-|PrivateValue/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
