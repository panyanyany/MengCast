import { execFile } from 'node:child_process'
import { chmod, chown, copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const maximumBytes = 32 * 1024 * 1024
export const EDITORIAL_RENDERER_IMAGE = 'mengcast-editorial-renderer:1'

/** 模型代码只在无网浏览器模块中运行。固化广播级 2D 动态信息图（HTML/SVG）视觉与动效风格规范。 */
export const EDITORIAL_ANIMATION_CODE_CONTRACT = [
  '【技术接口】在 code 字段提供浏览器 JavaScript ES 模块，导出 export function render({ root, width, height, time, duration, assets })（可返回 Promise）。',
  '画布为 1344×768、24 fps，已内置中文字体 "Noto Sans CJK SC"。首次调用在 root 内一次性构建完整 HTML + 内联 <svg viewBox="0 0 1344 768"> 分层骨架（bg、diagram、labels、header），后续每帧仅按 time（秒）与进度 p = Math.min(1, Math.max(0, time / duration)) 更新节点属性（transform、opacity、stroke-dashoffset、坐标、数字），绝不每帧重置 innerHTML。禁用外网资源、CDN、定时器与 Node.js API，不要使用 Three.js。',
  '',
  '【固定广播视觉风格模板（Vox + Kurzgesagt 电视新闻科普风）】',
  '1. 演播室呼应配色（严禁纯黑背景、严禁暗紫或黑色模糊剪影）：',
  '   - 背景：深海蓝径向渐变（#081529 → #102544）叠加极淡科技坐标网格（rgba(56,189,248,0.06)）与柔和环境光晕。',
  '   - 语义亮色：技术/载体/主流程用亮青蓝 #38BDF8 与青绿 #2DD4BF；关键节点/数据高亮用暖金 #FBBF24；痛点/风险/毒性用珊瑚红 #FB7185；保护/解毒/健康结果用翠绿 #34D399；卡片表面用 rgba(14,33,62,0.86) 配 1.5px 半透明亮边框与柔和发光滤镜。',
  '2. 安全区与构图铁律：',
  '   - 左上角 x:0..250, y:0..96 留给“示意动画”角标，勿放核心内容。',
  '   - 底部 y:590..768 为成片烧录字幕安全区，严禁放置任何核心图形、图例或说明文字。',
  '   - 主视觉集中在 x:72..1272, y:108..576；顶部居右或居中可放简洁中文标题条（28–32px 粗体白字）。',
  '3. 清晰信息表达（3 秒看懂原理）：',
  '   - 采用清晰扁平矢量图解（流程三步、双通道对比、剖面示意、带箭头虚线流向、简洁图标与高亮发光节点），每个关键对象必须带清晰中文标签（20–26px 亮白字 + 深蓝胶囊底或高对比色），字数简短（每标签 ≤10 字），绝不互相重叠遮挡。',
  '   - 不要只画抽象圆点或无标签几何体；必须让不听声音的观众一眼看懂因果关系和关键对比。',
  '4. 三拍叙事动效（全程流畅、有始有终）：',
  '   - 0%–22%：标题与场景主体按 easeOutCubic 错峰入场，建立空间结构；',
  '   - 22%–72%：核心机制分步高亮推进（路径虚线流动、载体沿贝塞尔轨迹移动、拦截/释放脉冲波、关键标签点亮）；',
  '   - 72%–100%：最终保护/对比结果卡片或状态徽章高亮定格，并保持柔和呼吸微动直至结束。',
  '5. 防文字裁切与防重叠：',
  '   - 顶部标题条、图例栏、阶段说明/结论卡片一律使用绝对定位的 HTML div（自动随中文宽度撑开并带内边距），不要用固定宽度的 SVG <rect> 框中文，避免文字超出边框；',
  '   - 图例、说明卡片与核心 SVG 图解严格分区摆放（例如图解居中、图例靠左上或右上安全区），绝不互相遮挡。',
].join('\n')

type Animation = { code: string; duration: number; output: string; assets?: Record<string, string> }
type Renderer = { image?: string; executable?: string; timeoutMs?: number }

/** 宿主只准备当前段文件和接收视频，代码解析与浏览器全部留在禁网容器中。 */
export async function renderEditorialAnimation(shot: Animation, config: Renderer = {}): Promise<void> {
  if (!shot.code.trim() || Buffer.byteLength(shot.code) > 64 * 1024) throw new Error('动画代码为空或超过大小上限。')
  if (!Number.isFinite(shot.duration) || shot.duration < 1 / 24 || shot.duration > 30) throw new Error('动画时长须为一帧至 30 秒。')
  const assets = Object.entries(shot.assets ?? {})
  if (assets.length > 8 || assets.some(([name]) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name))) {
    throw new Error('动画素材名称或数量无效。')
  }
  const image = config.image ?? EDITORIAL_RENDERER_IMAGE
  if (!/^[a-z0-9][a-z0-9./:@_-]*$/.test(image)) throw new Error('动画渲染镜像名称无效。')
  const executable = config.executable ?? 'docker'
  // 子进程环境是显式白名单。工作台全局 ProcessEnv 类型包含的业务配置不会传入。
  const env = { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv
  const hostUid = process.getuid?.() ?? 1000
  const containerUser = hostUid === 0 ? '1000:1000' : hostUid + ':' + (process.getgid?.() ?? 1000)
  const directory = await mkdtemp(join(tmpdir(), 'mengcast-editorial-'))
  const container = 'mengcast-editorial-' + randomUUID()
  const output = resolve(shot.output)
  const draft = output + '.' + randomUUID() + '.part'
  let timedOut = false
  try {
    // 运行用户能读专用输入目录，同时保持宿主上的临时目录不对其他用户开放。
    if (hostUid === 0) await chown(directory, 1000, 1000)
    await mkdir(join(directory, 'asset'), { mode: 0o755 })
    await writeFile(join(directory, 'scene.mjs'), shot.code, { mode: 0o644 })
    let assetBytes = 0
    for (const [name, input] of assets) {
      const info = await stat(input)
      assetBytes += info.size
      if (!info.isFile() || assetBytes > maximumBytes) throw new Error('动画素材不是可用文件或超过大小上限。')
      const cachedAsset = join(directory, 'asset', name)
      await copyFile(input, cachedAsset)
      await chmod(cachedAsset, 0o644)
    }

    const args = [
      'run', '--rm', '--init', '--pull=never', '--name', container, '--network=none', '--read-only',
      '--user=' + containerUser, '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
      '--cpus=2', '--memory=1536m', '--memory-swap=1536m', '--shm-size=128m',
      '--tmpfs=/tmp:rw,nosuid,nodev,size=256m,mode=1777',
      '--mount', 'type=bind,source=' + directory + ',target=/scene,readonly',
      image, String(shot.duration),
    ]
    let mp4: Buffer
    try {
      const result = await run(executable, args, {
        env, encoding: 'buffer', timeout: config.timeoutMs ?? 120_000, killSignal: 'SIGKILL', maxBuffer: maximumBytes,
      })
      mp4 = result.stdout
    } catch (error) {
      const failure = error as { killed?: boolean; code?: string | number; stderr?: Buffer }
      timedOut = !!failure.killed || failure.code === 124 || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      const sceneError = failure.stderr?.toString('utf8').match(/^MENGCAST_SCENE_ERROR (.+)$/m)?.[1]
      const detail = sceneError ? '动画渲染失败：' + sceneError.replace(/\p{C}/gu, ' ').slice(0, 220)
        : '无法运行独立动画容器。请检查 Docker 与本地渲染镜像。'
      // eslint-disable-next-line preserve-caught-error -- Docker 原始异常可能含私有宿主路径，仅传播分类后的错误。
      throw new Error(timedOut ? '动画渲染超时或输出超过大小上限。' : detail)
    }
    if (mp4.length < 64 || mp4.toString('ascii', 4, 8) !== 'ftyp') throw new Error('动画容器未返回可用的视频。')
    await writeFile(draft, mp4, { mode: 0o600, flag: 'wx' })
    await rename(draft, output)
  } finally {
    if (timedOut) await run(executable, ['rm', '-f', container], { env, timeout: 5000 }).catch(() => {})
    await rm(draft, { force: true })
    await rm(directory, { force: true, recursive: true })
  }
}
