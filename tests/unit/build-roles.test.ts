import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preview } from 'vite'
import { describe, expect, it } from 'vitest'
import { resolveBuildRole } from '../../src/build/build-roles'
import { resolvePublicBuildConfiguration } from '../../src/build/public-configuration'

const workers = resolvePublicBuildConfiguration({ SITE_URL: 'https://site.example' })
const vps = resolvePublicBuildConfiguration({ DEPLOY_TARGET: 'vps', SITE_URL: 'https://site.example', API_URL: 'https://api.example' })

describe('构建角色与公开部署目标分离', () => {
  it.each([workers, vps])('静态角色始终非CF预渲染，保留原目标公开配置', configuration => {
    const before = { ...configuration }
    expect(resolveBuildRole('app-frontend', configuration)).toMatchObject({ cloudflare: false, prerender: true,
      build: { outDir: 'dist/frontend', assetsDir: 'assets' } })
    expect(configuration).toEqual(before)
  })

  it('静态与后端两方向清理都只拥有互不包含的环境叶目录', () => {
    const frontend = resolveBuildRole('app-frontend', workers)
    const backend = resolveBuildRole('workers-backend', workers)
    expect(backend).toMatchObject({ cloudflare: true, prerender: false, build: { outDir: 'dist/workers', assetsDir: 'backend-assets' } })
    const directories = [frontend, backend].flatMap(role => Object.values(role.environments!).map(environment => {
      expect(environment.build.emptyOutDir).toBe(true)
      return environment.build.outDir
    }))
    expect(directories).toEqual(['dist/frontend/client', 'dist/frontend/render', 'dist/workers/client', 'dist/workers/server'])
    for (const directory of directories) {
      for (const other of directories.filter(value => value !== directory)) expect(other.startsWith(`${directory}/`)).toBe(false)
    }
    expect(new Set(directories).size).toBe(4)
  })

  it('旧入口保持现有默认Workers与VPS行为，不提前迁移构建脚本', () => {
    expect(resolveBuildRole('legacy', workers)).toEqual({ cloudflare: true, prerender: false, preview: undefined, build: undefined, environments: undefined })
    expect(resolveBuildRole('legacy', vps)).toEqual({ cloudflare: false, prerender: true, preview: { host: '127.0.0.1' }, build: undefined, environments: undefined })
    expect(workers.relativeApi).toBe(true)
    expect(vps.apiUrl).toBe('https://api.example')
  })

  it('VPS不能误产Workers后端，运行期非法角色立即失败', () => {
    expect(() => resolveBuildRole('workers-backend', vps)).toThrow('Workers backend requires the workers target')
    // 外部调用者可能在运行期绕过静态类型，仍不能产生共享输出目录。
    // @ts-expect-error 验证运行期角色边界。
    expect(() => resolveBuildRole('unknown', workers)).toThrow('Invalid build role')
  })
})

it.each([workers, vps])('独立动态分享角色不启CF/公开预渲染，资源与SSR成对且不占前端目录', configuration => {
  expect(resolveBuildRole('dynamic-share', configuration)).toEqual({ cloudflare: false, prerender: false, preview: undefined,
    build: { outDir: 'dist/dynamic-share', assetsDir: 'backend-assets' },
    environments: { client: { build: { outDir: 'dist/dynamic-share/client', emptyOutDir: true } },
      ssr: { build: { outDir: 'dist/dynamic-share/server', emptyOutDir: true } } },
  })
})

/** 实际绑定preview并fetch其公开解析地址，覆盖预渲染器使用的同一URL边界。 */
it.each([workers, vps])('静态preview解析地址与监听一致，默认DNS下真实HTTP可达', async configuration => {
  const root = await mkdtemp(join(tmpdir(), 'prerender-preview-'))
  let server: Awaited<ReturnType<typeof preview>> | undefined
  try {
    const output = join(root, 'dist'); await mkdir(output)
    await writeFile(join(output, 'index.html'), '<main>prerender-ready</main>')
    server = await preview({ root, configFile: false, logLevel: 'silent', build: { outDir: output },
      preview: { ...resolveBuildRole('app-frontend', configuration).preview, port: 0, open: false } })
    const address = server.resolvedUrls?.local[0]
    if (!address) throw new Error('Missing prerender preview address')
    expect(new URL(address).hostname).toBe('127.0.0.1')
    const response = await fetch(address)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<main>prerender-ready</main>')
  } finally { try { await server?.close() } finally { await rm(root, { recursive: true, force: true }) } }
})
