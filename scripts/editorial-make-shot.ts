import { execFile } from 'node:child_process'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

type EditorialVisualInput = {
  input: string
  kind: 'image' | 'video' | 'animation'
  label: string
  playbackSeconds?: number
}
export type EditorialPresenterBadge = {
  avatar: string
  name: string
  position: 'top-right' | 'bottom-right'
}
type EditorialMux = {
  audio: string
  output: string
  seconds: number
  speed: number
  presenter?: EditorialPresenterBadge
} & (EditorialVisualInput | { visuals: EditorialVisualInput[] })

/** 将主播参考图裁成 44×44 带青绿微光描边的圆形 RGBA 头像，仅在单帧上运行一次，耗时可忽略。 */
async function buildCircularAvatar(source: string, output: string, cwd: string) {
  await exec('ffmpeg', [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', source,
    '-vf', [
      'crop=min(iw\\,ih)*0.58:min(iw\\,ih)*0.58:(iw-ow)/2:ih*0.03',
      'scale=44:44:flags=lanczos',
      'format=rgba',
      "geq=r='if(gt(hypot(X-22,Y-22),19.8),121,r(X,Y))':g='if(gt(hypot(X-22,Y-22),19.8),223,g(X,Y))':b='if(gt(hypot(X-22,Y-22),19.8),212,b(X,Y))':a='if(lte(hypot(X-22,Y-22),21.2),255,0)'",
    ].join(','),
    '-frames:v', '1', '-c:v', 'png', '-update', '1', output,
  ], { cwd, timeout: 15_000, killSignal: 'SIGKILL' })
}

/** 资料与示意画面依次拼接，旁白全段连续，可选叠加主播小头像与实时音频驱动声波角标。 */
export async function muxEditorialShot(shot: EditorialMux) {
  const visuals = 'visuals' in shot ? shot.visuals : [shot]
  const frames = Math.round(shot.seconds * 24)
  if (!visuals.length || !Number.isSafeInteger(frames) || frames < visuals.length) throw new Error('资料镜头时长不受支持。')
  if (!Number.isFinite(shot.speed) || shot.speed < 0.5 || shot.speed > 2) throw new Error('旁白语速须介于 0.5 和 2 之间。')
  const outputPath = resolve(shot.output)
  const audioPath = resolve(shot.audio)
  const directory = await mkdtemp(join(dirname(outputPath), '.editorial-mux-'))
  const temporary = join(directory, 'shot.mp4')
  try {
    const inputs: string[] = []
    const filters: string[] = []
    const outputs: string[] = []
    for (const [index, visual] of visuals.entries()) {
      if (visual.playbackSeconds !== undefined && (!Number.isFinite(visual.playbackSeconds) || visual.playbackSeconds <= 0)) {
        throw new Error('素材播放时长无效。')
      }
      const labelText = visual.label.trim()
      const labelFile = `label-${index}.txt`
      if (labelText) await writeFile(join(directory, labelFile), labelText, 'utf8')
      const still = visual.kind === 'image' ? ['-loop', '1', '-framerate', '24'] : []
      inputs.push('-protocol_whitelist', 'file', ...still, '-i', resolve(visual.input))
      // 以整数帧分摊时长，避免素材越多时间误差越大。
      const count = Math.floor((index + 1) * frames / visuals.length) - Math.floor(index * frames / visuals.length)
      const seconds = count / 24
      const rate = visual.playbackSeconds ? `${seconds / visual.playbackSeconds}*` : ''
      const label = labelText
        ? `,drawtext=textfile=${labelFile}:expansion=none:font='Noto Sans CJK SC':fontcolor=white:fontsize=24:x=44:y=40:box=1:boxcolor=0x091529@0.78:boxborderw=11`
        : ''
      const pad = visual.kind === 'image' ? '' : `,tpad=stop_mode=clone:stop_duration=${seconds}`
      const output = `[v${index}]`
      // 真实资料图（带角标）用暗化虚化放大底图替代左右纯黑边；自带版头的新闻图卡本身为 16:9 满幅，直接等比缩放。
      const frame = visual.kind === 'image' && labelText
        ? `[${index}:v:0]split=2[bg${index}][fg${index}];` +
          `[bg${index}]scale=336:192:force_original_aspect_ratio=increase,crop=336:192,gblur=sigma=8,scale=1344:768:flags=bilinear,eq=brightness=-0.18:saturation=0.85,setsar=1[bgf${index}];` +
          `[fg${index}]scale=1344:768:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fgf${index}];` +
          `[bgf${index}][fgf${index}]overlay=(W-w)/2:(H-h)/2,format=yuv420p`
        : `[${index}:v:0]scale=1344:768:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1344:768:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`
      filters.push(`${frame},setpts=${rate}(PTS-STARTPTS),fps=24${label}${pad},trim=end_frame=${count},setpts=PTS-STARTPTS${output}`)
      outputs.push(output)
    }
    const baseVideo = outputs.length > 1 ? '[ordered]' : outputs[0]
    if (outputs.length > 1) filters.push(`${outputs.join('')}concat=n=${outputs.length}:v=1:a=0${baseVideo}`)

    const audioIndex = visuals.length
    inputs.push('-protocol_whitelist', 'file', '-i', audioPath)

    let videoMap = baseVideo
    let audioMap = `${audioIndex}:a:0`
    let extraAudioArgs: string[] = ['-af', `atempo=${shot.speed},apad`]

    if (shot.presenter) {
      const avatarPng = join(directory, 'avatar.png')
      await buildCircularAvatar(resolve(shot.presenter.avatar), avatarPng, directory)
      const presenterFile = 'presenter.txt'
      await writeFile(join(directory, presenterFile), `${shot.presenter.name} · 播报中`, 'utf8')
      const avatarIndex = audioIndex + 1
      inputs.push('-protocol_whitelist', 'file', '-i', avatarPng)
      const bx = 1066
      const by = shot.presenter.position === 'top-right' ? 36 : 614
      const bw = 224
      const bh = 56
      filters.push(
        `[${audioIndex}:a:0]atempo=${shot.speed},apad,asplit=2[aout][awave]`,
        `[awave]showwaves=s=144x20:mode=cline:rate=24:colors=0x5eead4:draw=full,format=rgba,colorkey=0x000000:0.08:0.08[wave]`,
        `${baseVideo}drawbox=x=${bx}:y=${by}:w=${bw}:h=${bh}:color=0x07172b@0.88:t=fill,` +
        `drawbox=x=${bx}:y=${by}:w=3:h=${bh}:color=0x79dfd4@0.98:t=fill,` +
        `drawtext=textfile=${presenterFile}:expansion=none:font='Noto Sans CJK SC':fontcolor=0xe2f5ff:fontsize=16:x=${bx + 62}:y=${by + 8}[withpill]`,
        `[withpill][${avatarIndex}:v:0]overlay=${bx + 10}:${by + 6}[withavatar]`,
        `[withavatar][wave]overlay=${bx + 62}:${by + 30},format=yuv420p[presented]`,
      )
      videoMap = '[presented]'
      audioMap = '[aout]'
      extraAudioArgs = []
    }

    await exec('ffmpeg', [
      '-nostdin', '-v', 'error', '-threads', '2', '-filter_complex_threads', '2',
      ...inputs,
      '-filter_complex', filters.join(';'), '-map', videoMap, '-map', audioMap,
      ...extraAudioArgs, '-t', String(frames / 24),
      '-ar', '48000', '-ac', '1', '-c:a', 'aac', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-preset', 'fast', '-threads', '2', '-movflags', '+faststart', temporary,
    ], { cwd: directory, timeout: 90_000, killSignal: 'SIGKILL' })
    await rename(temporary, outputPath)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
