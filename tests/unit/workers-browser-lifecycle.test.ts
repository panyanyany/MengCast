import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'

/** 真实SDK注册其退出钩子；只把业务替换为无外发的最小Worker，不模拟process信号。 */
async function start(mode = 'ready') {
  const root = await mkdtemp(resolve('.tmp/workers-browser-lifecycle-')), entry = resolve(root, 'entry.mjs')
  const helper = pathToFileURL(resolve('tests/e2e/paired-browser-server.ts')).href
  const launcher = pathToFileURL(resolve('tests/e2e/workers-browser-process.ts')).href
  const worker = resolve(root, 'worker.mjs')
  await writeFile(worker, "export default { fetch() { return new Response('owned-worker') } }")
  await writeFile(entry, `
import { runIsolatedWorkersProcess, WORKERS_BROWSER_CHILD } from ${JSON.stringify(launcher)};
if (process.env[WORKERS_BROWSER_CHILD] !== '1') await runIsolatedWorkersProcess(import.meta.filename);
else {
 const { createTestHarness } = await import('wrangler');
 const { writeFile } = await import('node:fs/promises');
 const { runPairedBrowserServer } = await import(${JSON.stringify(helper)});
 await runPairedBrowserServer({ label: 'SDK', control: 'ipc', artifactDirectory: ${JSON.stringify(root)},
  openFixture: async ({ full, signal }) => {
   const harness = createTestHarness({root:${JSON.stringify(root)},workers:[{config:{name:'isolated-lifecycle',main:${JSON.stringify(worker)},compatibility_date:'2026-06-19'}}]});
   const {url} = await harness.listen();
   await writeFile(${JSON.stringify(resolve(root, 'sdk-process.json'))},JSON.stringify({pid:process.pid,url:url.href}));
   if (${JSON.stringify(mode)}==='starting') {
    console.log('sdk-starting');
    await new Promise((_resolve,reject)=>signal.addEventListener('abort',async()=>{await harness.close();reject(signal.reason)},{once:true}));
   }
   if (${JSON.stringify(mode)}==='unexpected') process.exit(23);
   if (${JSON.stringify(mode)}==='unexpected-zero') process.exit(0);
   return {siteOrigin:'http://127.0.0.1:'+full.sitePort,apiOrigin:'http://127.0.0.1:'+full.apiPort, errors:[],mailAccepted:()=>0,
    close: async()=>{ await harness.close(); await new Promise(resolve=>setTimeout(resolve,30)); console.log('sdk-closed');
     if(${JSON.stringify(mode)}==='close-failure') throw new Error('owned-sdk-close-failure');
    }};
  }});
}

`)
  const child = spawn(process.execPath, [entry], { env: { ...process.env, E2E_PORT: '39184' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', data => { stdout += String(data) }); child.stderr.on('data', data => { stderr += String(data) })
  const exited = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  return { child, exited, stdout: () => stdout, stderr: () => stderr,
    root, processInfo: async () => JSON.parse(await readFile(resolve(root, 'sdk-process.json'), 'utf8')) as { pid: number; url: string },
    observation: async () => JSON.parse(await readFile(resolve(root, 'server-observation.json'), 'utf8')),
    async close() { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited } }
}

it('真实Workers SDK运行后父SIGTERM等待实际关闭及观测，不被SDK同步exit截断', async () => {
  const fixture = await start()
  try {
    await vi.waitFor(() => expect(fixture.stdout()).toContain('full browser ready'), { timeout: 30_000 })
    fixture.child.kill('SIGTERM')
    expect(await fixture.exited).toBe(0)
    expect(fixture.stdout()).toContain('sdk-closed')
    expect(await fixture.observation()).toMatchObject({ phase: 'running-closed', cleanup: 'passed' })
  } finally { await fixture.close() }
}, 40_000)


it.each(['starting', 'close-failure'] as const)('真实SDK启动取消及关闭失败必须完成清理并保留实际退出状态：%s', async mode => {
  const fixture = await start(mode)
  try {
    await vi.waitFor(() => expect(fixture.stdout()).toContain(mode === 'starting' ? 'sdk-starting' : 'full browser ready'), { timeout: 30_000 })
    fixture.child.kill('SIGTERM')
    expect(await fixture.exited).toBe(mode === 'starting' ? 0 : 1)
    expect(await fixture.observation()).toMatchObject({ phase: mode === 'starting' ? 'startup-cancelled' : 'running-closed', cleanup: mode === 'starting' ? 'passed' : 'failed' })
    if (mode === 'close-failure') expect(fixture.stderr()).toContain('owned-sdk-close-failure')
    const info = await fixture.processInfo()
    expect(() => process.kill(info.pid, 0)).toThrow()
    await expect(fetch(info.url)).rejects.toThrow()
  } finally { await fixture.close() }
}, 40_000)

it.each(['unexpected', 'unexpected-zero'])('实际SDK子进程意外退出不能被launcher报告成功：%s', async mode => {
  const fixture = await start(mode)
  try {
    expect(await fixture.exited).toBe(1)
    expect(fixture.stderr()).toContain(mode === 'unexpected' ? 'Workers browser child exited: 23' : 'Workers browser child exited without completed cleanup')
    await expect(fixture.observation()).rejects.toThrow('ENOENT')
    const info = await fixture.processInfo()
    expect(() => process.kill(info.pid, 0)).toThrow()
    await expect(fetch(info.url)).rejects.toThrow()
  } finally { await fixture.close() }
}, 40_000)

it('父进程异常死亡触发IPC断连，detached真实SDK仍关闭且不留下端口或孤儿', async () => {
  const fixture = await start()
  try {
    await vi.waitFor(() => expect(fixture.stdout()).toContain('full browser ready'), { timeout: 30_000 })
    const info = await fixture.processInfo()
    fixture.child.kill('SIGKILL'); await fixture.exited
    await vi.waitFor(async () => expect(await fixture.observation()).toMatchObject({ cleanup: 'passed' }), { timeout: 10_000 })
    await vi.waitFor(() => expect(() => process.kill(info.pid, 0)).toThrow(), { timeout: 10_000 })
    await expect(fetch(info.url)).rejects.toThrow()
  } finally { await fixture.close() }
}, 40_000)
