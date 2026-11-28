import { afterEach, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createBackendAssetHandler } from '../../src/runtime/backend-assets'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
it('配对后端资产正确MIME/HEAD/安全缓存，拒绝越界与未知文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'backend-assets-')); roots.push(root)
  await mkdir(join(root, 'backend-assets'))
  await writeFile(join(root, 'backend-assets/app.js'), 'export const ready = true')
  const handle = await createBackendAssetHandler(root)
  const get = await handle(new Request('https://site.example/backend-assets/app.js'))
  expect(get?.status).toBe(200)
  expect(get?.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  expect(get?.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
  expect(get?.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  const head = await handle(new Request('https://site.example/backend-assets/app.js', { method: 'HEAD' }))
  expect(await head?.text()).toBe('')
  expect(head?.headers.get('content-length')).toBe(get?.headers.get('content-length'))
  await symlink(join(root, 'backend-assets/app.js'), join(root, 'backend-assets/link.js'))
  for (const path of ['link.js', 'missing.js', 'app.js.map', '%2fsecret.js']) expect((await handle(new Request(`https://site.example/backend-assets/${path}`)))?.status).toBe(404)
  expect(await handle(new Request('https://site.example/api/me'))).toBeNull()
})
