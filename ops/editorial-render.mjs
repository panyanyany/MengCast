import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { chromium } from 'playwright-core'

const width = 1344
const height = 768
const fps = 24
const duration = Number(process.argv[2])
const output = '/tmp/shot.mp4'
const assetNames = await readdir('/scene/asset')
const javascript = 'text/javascript; charset=utf-8'
const assetMimeTypes = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}
const resources = new Map([
  ['/scene.mjs', ['/scene/scene.mjs', javascript]],
  ...['three.module.js', 'three.core.js'].map(name => [
    '/three/' + name, [join('/opt/renderer/node_modules/three/build', name), javascript],
  ]),
  ...assetNames.map(name => ['/asset/' + name, [join('/scene/asset', name), assetMimeTypes[extname(name).toLowerCase()] ?? 'application/octet-stream']]),
])

/** 仅在容器回环提供已登记的模块和素材，不挂载或遍历宿主路径。 */
const server = createServer(async (request, response) => {
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:",
  )
  if (request.method !== 'GET') return response.writeHead(405).end()
  if (request.url === '/') {
    return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>MengCast</title>` +
      `<style>*{box-sizing:border-box;margin:0;padding:0}html,body{width:${width}px;height:${height}px;overflow:hidden;background:#091529;` +
      `font-family:"Noto Sans CJK SC","Source Han Sans SC",sans-serif;-webkit-font-smoothing:antialiased}` +
      `#stage{position:relative;width:${width}px;height:${height}px;overflow:hidden}</style></head>` +
      `<body><div id="stage"></div></body></html>`,
    )
  }
  const resource = resources.get(request.url)
  if (!resource) return response.writeHead(404).end()
  try {
    const data = await readFile(resource[0])
    response.writeHead(200, { 'Content-Type': resource[1] }).end(data)
  } catch {
    response.writeHead(404).end()
  }
})

let browser
let encoder
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  // 浏览器无外网，进程、资源和文件系统受外层容器限制。
  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--renderer-process-limit=2'],
  })
  const page = await browser.newPage({ viewport: { width, height } })
  await page.goto('http://127.0.0.1:' + server.address().port)
  const mode = await page.evaluate(async ({ width, height, duration, assetNames }) => {
    const animation = await import('/scene.mjs')
    const assets = Object.fromEntries(assetNames.map(name => [name, '/asset/' + name]))
    // 优先使用 2D HTML/SVG 动态信息图入口；保留 Three.js frame() 兼容旧脚本。
    if (typeof animation.render === 'function') {
      const root = document.getElementById('stage')
      globalThis.renderEditorialFrame = async time => {
        await animation.render({ root, width, height, assets, time, duration })
        return null
      }
      return 'dom'
    }
    if (typeof animation.frame !== 'function') throw new Error('动画模块缺少 render 或 frame 函数')
    const THREE = await import('/three/three.module.js')
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
    renderer.setSize(width, height)
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 1000)
    camera.position.set(0, 0, 5)
    globalThis.renderEditorialFrame = async time => {
      await animation.frame({ THREE, scene, camera, assets, time, duration })
      renderer.render(scene, camera)
      return renderer.domElement.toDataURL('image/jpeg', 0.9).split(',')[1]
    }
    return 'webgl'
  }, { width, height, duration, assetNames })

  encoder = spawn('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-vcodec', 'mjpeg',
    '-i', 'pipe:0', '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast',
    '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output,
  ], { stdio: ['pipe', 'ignore', 'pipe'] })
  let encoderStderr = ''
  encoder.stderr?.setEncoding('utf8').on('data', chunk => { encoderStderr = (encoderStderr + chunk).slice(-320) })
  const encoded = once(encoder, 'close')
  encoded.catch(() => {})
  let encodingFailure
  encoder.stdin.on('error', error => { encodingFailure = error })
  // DOM 模式直接走 CDP Page.captureScreenshot，绕过 Playwright 每帧稳定性等待，渲染提速显著。
  const cdp = mode === 'dom' ? await page.context().newCDPSession(page) : undefined
  for (let index = 0; index < Math.ceil(fps * duration); index += 1) {
    if (encodingFailure) throw new Error('动画编码未完成' + (encoderStderr.trim() ? '：' + encoderStderr.trim() : ''))
    const time = index / fps
    let frameBytes
    if (cdp) {
      await page.evaluate(t => globalThis.renderEditorialFrame(t), time)
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 86 })
      frameBytes = Buffer.from(data, 'base64')
    } else {
      frameBytes = Buffer.from(await page.evaluate(t => globalThis.renderEditorialFrame(t), time), 'base64')
    }
    if (!encoder.stdin.write(frameBytes)) {
      const drained = await Promise.race([once(encoder.stdin, 'drain').then(() => true), encoded.then(() => false)])
      if (!drained) throw new Error('动画编码未完成' + (encoderStderr.trim() ? '：' + encoderStderr.trim() : ''))
    }
  }
  encoder.stdin.end()
  const [status] = await encoded
  if (status !== 0) throw new Error('动画编码未完成' + (encoderStderr.trim() ? '：' + encoderStderr.trim() : ''))
  await pipeline(createReadStream(output), process.stdout)
} catch (error) {
  const rawMessage = typeof error?.message === 'string' && error.message.trim() ? error.message : String(error)
  const firstLine = rawMessage.split('\n')[0]
  const stackLine = typeof error?.stack === 'string' ? error.stack.match(/\bscene\.mjs:\d{1,6}\b/)?.[0] : undefined
  const combined = stackLine && !firstLine.includes(stackLine) ? `${firstLine} (${stackLine})` : firstLine
  const summary = combined.replace(/\p{C}/gu, ' ').slice(0, 220)
  process.stderr.write('MENGCAST_SCENE_ERROR ' + summary + '\n')
  process.exitCode = 1
} finally {
  if (encoder && encoder.exitCode === null) encoder.kill()
  await browser?.close()
  server.close()
}
