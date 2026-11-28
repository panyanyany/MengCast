import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { renderEditorialSourceCard } from '../../scripts/editorial-source-card'

const source = {
  title: '地方交通管理局发布新版施工公告',
  source: 'https://transport.example.org/announcements/bridge',
  published: '2026-11-20',
  summary: '施工前准备工作已就绪。大桥将于周六夜间关闭，车辆请改走南侧道路。',
}

let directory: string | undefined

async function outputPath() {
  directory = await mkdtemp(join(tmpdir(), 'mengcast-source-card-test-'))
  return join(directory, 'source.png')
}

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
})

describe('官方原文摘录图卡', () => {
  it('为可在原文核对的中文段落保存带来源的有效 PNG', async () => {
    const output = await outputPath()
    const card = await renderEditorialSourceCard({ source, excerpt: '大桥将于周六夜间关闭，车辆请改走南侧道路。', output })
    const image = await readFile(output)
    expect(card).toMatchObject({
      source: 'https://transport.example.org/announcements/bridge',
      title: '地方交通管理局发布新版施工公告',
      published: '2026-11-20',
      excerpt: '大桥将于周六夜间关闭，车辆请改走南侧道路。',
      excerptStart: 11,
      redactedRanges: [],
    })
    expect(image.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(image.readUInt32BE(16)).toBeGreaterThanOrEqual(1000)
    expect(image.readUInt32BE(20)).toBeGreaterThanOrEqual(500)
  }, 15_000)

  it('遮挡给定的原文范围，并保留遮挡位置和出处', async () => {
    const output = await outputPath()
    const excerpt = '联系人：张三。请安排现场施工。'
    const card = await renderEditorialSourceCard({
      source: { ...source, summary: excerpt, title: '张三发布施工公告' },
      excerpt,
      output,
      redact: [{ start: 4, end: 6 }],
    })
    expect(card).toMatchObject({
      title: '【已遮挡】发布施工公告',
      excerpt: '联系人：【已遮挡】。请安排现场施工。',
      excerptStart: 0,
      excerptEnd: excerpt.length,
      redactedRanges: [{ start: 4, end: 6 }],
      source: source.source,
    })
    expect(JSON.stringify(card)).not.toContain('张三')
    expect((await readFile(output)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  }, 15_000)

  it('拒绝不在核实范围中的摘录或无效的遮挡范围，并保留原有图卡', async () => {
    const output = await outputPath()
    await writeFile(output, 'previous')
    await expect(renderEditorialSourceCard({ source, excerpt: '预计下周一开工。', output }))
      .rejects.toThrow(/核实原文/u)
    await expect(renderEditorialSourceCard({
      source, excerpt: '施工前准备工作已就绪。', output, redact: [{ start: 1, end: 100 }],
    })).rejects.toThrow(/遮挡范围/u)
    await expect(readFile(output, 'utf8')).resolves.toBe('previous')
  })

  it('支持中文要点与核心数字新闻图卡，同时保留原文摘录核验与出处', async () => {
    const output = await outputPath()
    const card = await renderEditorialSourceCard({
      source,
      excerpt: '大桥将于周六夜间关闭，车辆请改走南侧道路。',
      output,
      summary: {
        kicker: '交通提醒 · 原文核实',
        headline: '大桥周六夜间封闭施工',
        metric: '周六夜间关闭',
        points: ['施工前准备工作已经就绪', '过往车辆需改走南侧道路'],
      },
    })
    const image = await readFile(output)
    expect(card).toMatchObject({
      source: 'https://transport.example.org/announcements/bridge',
      excerpt: '大桥将于周六夜间关闭，车辆请改走南侧道路。',
    })
    expect(image.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(image.readUInt32BE(16)).toBe(1344)
    expect(image.readUInt32BE(20)).toBe(768)
  }, 15_000)

  it('中文要点图卡同步遮挡指定敏感片段与联系方式，防止明文泄露', async () => {
    const output = await outputPath()
    const excerpt = '联系人：张三，邮箱 ops@example.org，咨询请拨 +1 415 555 0199。'
    const card = await renderEditorialSourceCard({
      source: { ...source, summary: excerpt },
      excerpt,
      output,
      redact: [{ start: 4, end: 6 }],
      summary: {
        kicker: '公告要点',
        headline: '张三公布咨询方式',
        metric: 'ops@example.org',
        points: ['请联系张三或发送邮件至 ops@example.org', '热线电话 +1 415 555 0199'],
      },
    })
    expect(card.excerpt).not.toContain('张三')
    expect(JSON.stringify(card.summary)).not.toMatch(/张三|ops@example\.org|415 555 0199/u)
    expect(card.summary).toMatchObject({
      headline: '【已遮挡】公布咨询方式',
      metric: '【已遮挡】',
      points: ['请联系【已遮挡】或发送邮件至 【已遮挡】', '热线电话 【已遮挡】'],
    })
  }, 15_000)
})
