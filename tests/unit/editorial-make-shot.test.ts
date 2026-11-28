import { describe, expect, it } from 'vitest'
import { muxEditorialShot } from '../../scripts/editorial-make-shot.ts'

describe('editorial-make-shot 参数边界', () => {
  it('拒绝非法语速、时长和播放速率参数，避免直接触发 FFmpeg 晦涩报错', async () => {
    await expect(muxEditorialShot({
      input: 'missing.png', kind: 'image', label: '', audio: 'missing.wav', output: 'out.mp4', seconds: 0, speed: 1,
    })).rejects.toThrow(/时长/u)
    await expect(muxEditorialShot({
      input: 'missing.png', kind: 'image', label: '', audio: 'missing.wav', output: 'out.mp4', seconds: 2, speed: 3,
    })).rejects.toThrow(/语速/u)
    await expect(muxEditorialShot({
      input: 'missing.png', kind: 'image', label: '', audio: 'missing.wav', output: 'out.mp4', seconds: 2, speed: 1, playbackSeconds: -1,
    })).rejects.toThrow(/播放时长/u)
  })
})
