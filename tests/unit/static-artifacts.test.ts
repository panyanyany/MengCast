import { staticArtifactPages } from '../../src/shared/static-artifact-pages'
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { writeStaticSiteAssets } from '../../src/build/static-site-assets'
import { inlineScriptTexts, collectStaticHeaderEntries, writeStaticHeaderManifest } from '../../src/build/static-artifacts'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })

/** 建立完整真实文件树，不把缺少已注册页面当作成功构建。 */
async function artifacts() {
  const root = await mkdtemp(join(tmpdir(), 'static-headers-'))
  directories.push(root)
  for (const page of staticArtifactPages()) {
    const path = join(root, page.file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '<!doctype html><script>console.log("图😀")</script><script src="/assets/main.js"></script>')
  }
  return root
}

it('成熟HTML解析保留script原文、Unicode与实体，排除外链并拒绝旧nonce', () => {
  expect(inlineScriptTexts('<script>"&amp;";\r\na()</script><script type="application/ld+json">{"x":1}</script><script src="/x.js">ignored</script>'))
    .toEqual(['"&amp;";\na()', '{"x":1}'])
  expect(inlineScriptTexts('<script>"</not-script>"</script>')).toEqual(['"</not-script>"'])
  expect(() => inlineScriptTexts('<script nonce="old" src="/x.js"></script>')).toThrow('Static script must not carry a nonce')
})

it('逐页hash独立、私壳noindex、只输出公开header元数据且保留原_headers', async () => {
  const root = await artifacts()
  await writeFile(join(root, '_headers'), 'existing cache policy\n')
  await writeFile(join(root, 'pricing/index.html'), '<script>different()</script>')
  const entries = await writeStaticHeaderManifest(root, 'https://api.example')
  const home = entries.find(page => page.path === '/')!, pricing = entries.find(page => page.path === '/pricing')!
  expect(home.inlineScriptCount).toBe(1)
  expect(home.headers['Content-Security-Policy-Report-Only']).toContain("'sha256-J3+N8/MgnbXEZsKJenWz4mbeqZuqqkqXiDhYDT1TM58='")
  expect(pricing.headers['Content-Security-Policy-Report-Only']).not.toEqual(home.headers['Content-Security-Policy-Report-Only'])
  for (const shell of entries.filter(page => page.path.startsWith('/_shells/'))) expect(shell.headers).toHaveProperty('X-Robots-Tag', 'noindex, nofollow')
  expect(home.headers).not.toHaveProperty('X-Robots-Tag')
  const text = await readFile(join(root, 'static-security-headers.json'), 'utf8')
  expect(JSON.parse(text)).toEqual({ version: 1, pages: entries })
  expect(text).not.toContain('console.log')
  expect(text).not.toContain('nonce-')
  expect(await readFile(join(root, '_headers'), 'utf8')).toBe('existing cache policy\n')
  expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
})

it('缺少预渲染页面时保留旧manifest，不能写半份header', async () => {
  const root = await artifacts()
  await writeFile(join(root, 'static-security-headers.json'), 'previous complete manifest')
  await rm(join(root, 'pricing/index.html'))
  await expect(writeStaticHeaderManifest(root, 'https://api.example')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(root, 'static-security-headers.json'), 'utf8')).toBe('previous complete manifest')
})

it('未注册HTML与指向目录外的symlink直接失败', async () => {
  const root = await artifacts()
  await writeFile(join(root, 'unknown.html'), '<script>unexpected()</script>')
  await expect(writeStaticHeaderManifest(root, 'https://api.example')).rejects.toThrow('Unexpected static HTML artifact')
  await rm(join(root, 'unknown.html'))
  const outside = await mkdtemp(join(tmpdir(), 'outside-static-'))
  directories.push(outside)
  await writeFile(join(outside, 'secret.html'), '<script>private()</script>')
  await rm(join(root, 'pricing/index.html'))
  await symlink(join(outside, 'secret.html'), join(root, 'pricing/index.html'))
  await expect(writeStaticHeaderManifest(root, 'https://api.example')).rejects.toThrow('Static artifact must not be a symlink')
})


it('纯静态模式页面清单无私人壳且包含真实404', () => {
  const pages = staticArtifactPages('static')
  expect(pages.some(page => page.privateShell)).toBe(false)
  expect(pages.some(page => page.path === '/pricing')).toBe(false)
  expect(pages.some(page => page.file === '404.html')).toBe(true)
})


it('纯静态逐页扫描不允许私人壳混进产物，404参与hash扫描', async () => {
  const root = await mkdtemp(join(tmpdir(), 'static-site-'))
  directories.push(root)
  for (const page of staticArtifactPages('static').filter(page => page.file !== '404.html')) {
    const file = join(root, page.file)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '<script>page()</script>')
  }
  await writeStaticSiteAssets(root, 'https://site.example')
  const entries = await collectStaticHeaderEntries(root, 'https://site.example', 'static')
  await expect(readFile(join(root, 'static-security-headers.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(entries.find(page => page.file === '404.html')?.inlineScriptCount).toBe(0)
  expect(entries.every(page => !page.headers['Content-Security-Policy-Report-Only'].includes('report-uri'))).toBe(true)
  await mkdir(join(root, '_shells'))
  await writeFile(join(root, '_shells/private-en.html'), '<script>private()</script>')
  await expect(collectStaticHeaderEntries(root, 'https://site.example', 'static')).rejects.toThrow('Unexpected static HTML artifact')
})
