import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEditorialVideoExcerpt, createEditorialVisionJudge } from '../../scripts/editorial-video-excerpt.ts'

const exec = promisify(execFile)
const source = 'https://studio.example/official-demo'
const purpose = '显示界面从红色变成蓝色'
let folder: string
let input: string

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'mengcast-excerpt-test-'))
  input = join(folder, 'original.mp4')
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64:r=24:d=2',
    '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=24:d=2', '-filter_complex', 'concat=n=2:v=1:a=0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', input])
})

afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true })
})

describe('采编视频片段', () => {
  it('按已知的原片起止时间裁剪非开头画面，并保留原片和出处', async () => {
    const output = join(folder, 'known.mp4')
    const retained = await readFile(input)
    const result = await createEditorialVideoExcerpt({ input, output, source, purpose, range: { startSeconds: 2, endSeconds: 3 } })
    expect(result).toEqual({ status: 'ready', output, source, startSeconds: 2, endSeconds: 3 })

    const duration = await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', output])
    expect(Number(duration.stdout)).toBeCloseTo(1, 2)
    const { stdout: pixel } = await exec('ffmpeg', ['-v', 'error', '-i', output, '-vf', 'scale=1:1',
      '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' })
    expect(pixel[2]).toBeGreaterThan(200)
    expect(pixel[0]).toBeLessThan(30)
    expect(await readFile(input)).toEqual(retained)
  })

  it('没有原片时间码时向视觉模型提供带时码的 JPEG 画面，保存所用证据后裁剪', async () => {
    const output = join(folder, 'selected.mp4')
    const result = await createEditorialVideoExcerpt({ input, output, source, purpose, subtitleHints: '记录于官方演示',
      judge: async ({ frames, durationSeconds, subtitleHints }) => {
        expect(durationSeconds).toBeCloseTo(4, 2)
        expect(subtitleHints).toBe('记录于官方演示')
        expect(frames.length).toBeGreaterThanOrEqual(4)
        expect(frames.every(frame => frame.jpeg.readUInt16BE(0) === 0xffd8)).toBe(true)
        expect(frames.slice(1).every((frame, index) => frame.timeSeconds > frames[index].timeSeconds)).toBe(true)
        const evidenceFrameIds = frames.filter(frame => frame.timeSeconds >= 0.7 && frame.timeSeconds <= 2.8).map(frame => frame.id)
        return { status: 'selected', startSeconds: 0.7, endSeconds: 2.8, evidenceFrameIds, reason: '先后可看见红、蓝画面' }
      },
    })
    expect(result).toMatchObject({ status: 'ready', output, source, startSeconds: 0.7, endSeconds: 2.8,
      reason: '先后可看见红、蓝画面', evidence: expect.arrayContaining([expect.objectContaining({ id: expect.any(String), timeSeconds: expect.any(Number) })]),
    })
    expect((await readFile(output)).toString('ascii', 4, 8)).toBe('ftyp')
  })

  it('无法核实证据帧或视觉服务不可用时保持待核，没有可播文件', async () => {
    const output = join(folder, 'unverified.mp4')
    const options = { input, output, source, purpose }
    const reply = await createEditorialVideoExcerpt({ ...options, judge: async ({ frames }) => ({
      status: 'selected', startSeconds: 0.2, endSeconds: 1.5,
      evidenceFrameIds: [frames[0].id, 'unknown-id'], reason: '证据引用不可核对',
    }) })
    expect(reply).toEqual({ status: 'pending', reason: 'evidence-insufficient' })
    expect(await createEditorialVideoExcerpt(options)).toEqual({ status: 'pending', reason: 'vision-unavailable' })
    expect(await createEditorialVideoExcerpt({ ...options, range: { startSeconds: 3, endSeconds: 5 } }))
      .toEqual({ status: 'pending', reason: 'invalid-range' })
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([401, 400, 422])('发送实际关键帧，首选图像接口返回 HTTP %s 后切换同能力备用', async status => {
    const next = { status: 'selected', startSeconds: 0, endSeconds: 1, evidenceFrameIds: ['frame-1', 'frame-2'], reason: '有可见证据' }
    const judge = createEditorialVisionJudge([
      { name: 'first', apiBase: 'https://first.example/v1', apiKey: 'test-secret-1', model: 'vision-a' },
      { name: 'second', apiBase: 'https://second.example/v1', apiKey: 'test-secret-2', model: 'vision-b' },
    ], async (url, init) => {
      if (String(url).startsWith('https://first.example')) return new Response('request rejected by provider', { status })
      expect(url).toBe('https://second.example/v1/chat/completions')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-secret-2')
      const body = JSON.parse(String(init?.body))
      expect(body.model).toBe('vision-b')
      expect(body.messages[1].content).toEqual(expect.arrayContaining([
        { type: 'text', text: '帧 frame-1，原片时间码 0 秒' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2Q==' } },
      ]))
      return Response.json({ choices: [{ message: { content: JSON.stringify(next) } }] })
    })
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    expect(await judge({ purpose, durationSeconds: 4, frames: [
      { id: 'frame-1', timeSeconds: 0, jpeg }, { id: 'frame-2', timeSeconds: 0.8, jpeg },
    ] })).toEqual(next)
  })
})
