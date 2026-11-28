import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'

/** Node24直接载入helper的可擦除类型，不借tsx/数据库或模拟process信号。 */
async function start(mode: 'starting' | 'unknown' | 'ready' | 'close-failure' | 'fatal') {
  const root = await mkdtemp(resolve('.tmp/paired-browser-server-'))
  const entry = resolve(root, 'entry.mjs'), artifacts = resolve(root, 'artifacts')
  const helper = pathToFileURL(resolve('tests/e2e/paired-browser-server.ts')).href
  await writeFile(entry, `
import { runPairedBrowserServer } from ${JSON.stringify(helper)};
const mode = ${JSON.stringify(mode)};
await runPairedBrowserServer({ label: 'Fixture', artifactDirectory: ${JSON.stringify(artifacts)},
  openFixture: async ({ signal, full }) => {
    if (mode === 'unknown') throw new Error('owned-unexpected-startup');
    const timer = setInterval(() => {}, 1000);
    if (mode === 'starting') return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { clearInterval(timer); reject(signal.reason); }, { once: true });
      console.log('fixture-starting');
    });
    let fatalResolve;
    const fatal = mode === 'fatal' ? new Promise(resolve => { fatalResolve = resolve; }) : undefined;
    if (mode === 'fatal') process.once('SIGUSR2', () => {
      fatalResolve({ error: new Error('owned-fatal') });
      queueMicrotask(() => process.kill(process.pid, 'SIGTERM'));
    });
    return { siteOrigin: 'http://127.0.0.1:' + full.sitePort, apiOrigin: 'http://127.0.0.1:' + full.apiPort,
      errors: [], mailAccepted: () => 2, fatal,
      close: async () => { clearInterval(timer); console.log('fixture-closed');
        await new Promise(resolve => setTimeout(resolve, 20));
        if (mode === 'close-failure') throw new Error('owned-close-failure');
      } };
  } });
`)
  const child = spawn(process.execPath, [entry], { env: { ...process.env, E2E_PORT: '39182' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', data => { stdout += String(data) }); child.stderr.on('data', data => { stderr += String(data) })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  return { child, exited, stdout: () => stdout, stderr: () => stderr,
    observation: async () => JSON.parse(await readFile(resolve(artifacts, 'server-observation.json'), 'utf8')),
    async close() { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited } }
}

it('启动期真实SIGTERM仅取消自身启动，等待清理后退出0', async () => {
  const fixture = await start('starting')
  try {
    await vi.waitFor(() => expect(fixture.stdout()).toContain('fixture-starting'))
    fixture.child.kill('SIGTERM')
    expect(await fixture.exited).toEqual({ code: 0, signal: null })
    expect(await fixture.observation()).toMatchObject({ phase: 'startup-cancelled', cleanup: 'passed' })
  } finally { await fixture.close() }
})

it('未知启动失败退出1并保留原始错误及堆栈', async () => {
  const fixture = await start('unknown')
  try {
    expect(await fixture.exited).toEqual({ code: 1, signal: null })
    expect(fixture.stderr()).toContain('Error: owned-unexpected-startup')
    expect(fixture.stderr()).toContain('entry.mjs:')
  } finally { await fixture.close() }
})

it.each(['ready', 'close-failure'] as const)('运行期真实SIGTERM执行close并记录实际结果：%s', async mode => {
  const fixture = await start(mode)
  try {
    await vi.waitFor(() => expect(fixture.stdout()).toContain('full browser ready'))
    fixture.child.kill('SIGTERM')
    expect(await fixture.exited).toEqual({ code: mode === 'ready' ? 0 : 1, signal: null })
    expect(fixture.stdout()).toContain('fixture-closed')
    expect(await fixture.observation()).toMatchObject({ phase: 'running-closed', cleanup: mode === 'ready' ? 'passed' : 'failed' })
    if (mode === 'close-failure') expect(fixture.stderr()).toContain('Error: owned-close-failure')
  } finally { await fixture.close() }
})

it('致命失败与SIGTERM同轮发生时不得被正常关闭覆成退出0', async () => {
  const fixture = await start('fatal')
  try {
    await vi.waitFor(() => expect(fixture.stdout()).toContain('full browser ready'))
    fixture.child.kill('SIGUSR2')
    expect(await fixture.exited).toEqual({ code: 1, signal: null })
    expect(fixture.stderr()).toContain('owned-fatal')
    expect(await fixture.observation()).toMatchObject({ cleanup: 'passed' })
  } finally { await fixture.close() }
})
