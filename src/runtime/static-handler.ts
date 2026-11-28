import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { parseStaticHeaderManifest } from './static-header-manifest'
import { createStaticApplication } from './static-application'

/** 磁盘适配只读取所选构建根内的普通文件，拒绝每一级符号链接。 */
export async function createStaticHandler(directory: string, options: { developmentCheckout?: boolean } = {}) {
  const root = await realpath(directory)
  const pages = parseStaticHeaderManifest(await readFile(resolve(root, 'static-security-headers.json'), 'utf8'))
  return createStaticApplication(pages, async file => {
    try {
      // 每段都拒绝symlink，且实际文件必须仍在所选client根，不能开放任意磁盘资源。
      let current = root
      for (const part of file.split('/')) {
        current = resolve(current, part)
        if ((await lstat(current)).isSymbolicLink()) return null
      }
      const actual = await realpath(current), inside = relative(root, actual)
      if (inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) return null
      return new Uint8Array(await readFile(actual))
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
      throw error
    }
  }, options)
}
