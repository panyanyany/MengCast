import { publicPagePaths, type ApplicationMode } from '../config/pages'
import { privateShellPages } from './private-shells'

/** 文件清单来自已注册页面；manifest只公开URL/header，不保存HTML、脚本正文或环境。 */
export function staticArtifactPages(mode: ApplicationMode = 'full') {
  return [
    ...publicPagePaths(mode).map(path => ({ path, file: path === '/' ? 'index.html' : `${path.slice(1)}/index.html`, privateShell: false })),
    ...(mode === 'full'
      ? privateShellPages().map(page => ({ path: page.prerender.outputPath, file: page.prerender.outputPath.slice(1), privateShell: true }))
      : [{ path: '/404.html', file: '404.html', privateShell: false }]),
  ]
}
