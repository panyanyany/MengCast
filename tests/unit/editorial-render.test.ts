import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { renderEditorialAnimation } from '../../scripts/editorial-render'

const fixtures: string[] = []
const code = 'export function frame() {}'

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 用真实 CLI 进程模拟 Docker 服务边界，检查宿主产物和失败行为。 */
async function prepare(script: string) {
  const directory = await mkdtemp(join(tmpdir(), 'editorial-render-test-'))
  fixtures.push(directory)
  const docker = join(directory, 'docker')
  await writeFile(docker, '#!/bin/sh\n' + script, { mode: 0o700 })
  const output = join(directory, 'shot.mp4')
  const asset = join(directory, 'reference.txt')
  await writeFile(asset, 'reference')
  return { output, asset, docker }
}

it('在受限容器中制作镜头并保存转交的视频', async () => {
  vi.stubEnv('EDITORIAL_RENDER_TEST_SECRET', 'test-only')
  const script = [
    '[ "$1" = run ] || exit 125',
    'for required in --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --memory=1536m --cpus=2 --pids-limit=128; do case " $* " in *" $required "*) ;; *) exit 125;; esac; done',
    'case " $* " in *" --user="[1-9]*:*) ;; *) exit 125;; esac',
    '[ -z "$EDITORIAL_RENDER_TEST_SECRET" ] || exit 125',
    'for flag in "$@"; do case "$flag" in type=bind,source=*,target=/scene,readonly) input="${flag#type=bind,source=}"; input="${input%,target=/scene,readonly}";; esac; done',
    'test -f "$input/scene.mjs" && test -f "$input/asset/reference.txt" || exit 125',
    'exec cat tests/fixtures/video-6s.mp4',
  ].join('\n')
  const { output, asset, docker } = await prepare(script)
  await renderEditorialAnimation({ code, duration: 0.1, output, assets: { 'reference.txt': asset } }, { executable: docker })
  await expect(readFile(output)).resolves.toEqual(await readFile('tests/fixtures/video-6s.mp4'))
})

it('保留已有成片并只返回分类后的动画错误', async () => {
  const { output, docker } = await prepare('printf "private daemon message\\nMENGCAST_SCENE_ERROR 缺少 frame 函数\\n" >&2; exit 1')
  await writeFile(output, 'old video')
  await expect(renderEditorialAnimation({ code, duration: 1, output }, { executable: docker }))
    .rejects.toThrow(/^动画渲染失败：缺少 frame 函数$/)
  await expect(readFile(output, 'utf8')).resolves.toBe('old video')
})

it('停止超时容器并丢弃不完整视频', async () => {
  const { output, docker } = await prepare('if [ "$1" = rm ]; then touch "$(dirname "$0")/stopped"; exit 0; fi\nwhile :; do :; done')
  await expect(renderEditorialAnimation({ code, duration: 1, output }, { executable: docker, timeoutMs: 100 }))
    .rejects.toThrow('动画渲染超时')
  await expect(readFile(output)).rejects.toThrow('ENOENT')
  await expect(readFile(join(output, '..', 'stopped'), 'utf8')).resolves.toBe('')
})
