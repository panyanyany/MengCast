import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve, relative } from 'node:path'
import { expect, it, vi } from 'vitest'

/** 实际Node与TCP进程树，不用kill调用次数替代端口和排空结果。 */
async function fixture(mode: 'failure' | 'signal') {
  const root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/development-processes-'))
  const service = relative(process.cwd(), resolve(root, 'service.mjs'))
  await writeFile(service, `import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const name=process.argv[2], root=${JSON.stringify(root)};
const child=name==='front'?spawn(process.execPath,[${JSON.stringify(service)},'grandchild'],{stdio:'inherit'}):null;
const server=createServer((_req,res)=>res.end('ready'));
server.listen(0,'127.0.0.1',()=>writeFileSync(root+'/'+name+'.json',JSON.stringify({port:server.address().port,pid:process.pid})));
let closing=false;
process.on('SIGTERM',()=>{if(closing)return;closing=true;setTimeout(()=>server.close(()=>writeFileSync(root+'/'+name+'.stopped','drained')),100)});
`)
  const failure = relative(process.cwd(), resolve(root, 'failure.mjs'))
  await writeFile(failure, `import { existsSync } from 'node:fs';const t=setInterval(()=>{if(['front','api','grandchild'].every(x=>existsSync(${JSON.stringify(root)}+'/'+x+'.json'))){clearInterval(t);process.exitCode=7}},20);`)
  const main = resolve(root, 'main.mjs')
  const commands = ['front', 'api', ...(mode === 'signal' ? ['task'] : [])].map(name => ({ name, command: `node ${service} ${name}` }))
  if (mode === 'failure') commands.push({ name: 'failure', command: `node ${failure}` })
  await writeFile(main, `import { runDevelopmentProcesses } from ${JSON.stringify(resolve('scripts/development-processes.ts'))};
try{await runDevelopmentProcesses(${JSON.stringify(commands)},{killTimeout:2000});process.exitCode=0}catch(error){console.error(error);process.exitCode=1}`)
  let stderr = ''
  const child = spawn(process.execPath, [main], { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', () => {}); child.stderr.on('data', value => { stderr += String(value) })
  const exited = new Promise<number | null>((done, reject) => { child.once('error', reject); child.once('exit', done) })
  const names = ['front', 'api', 'grandchild', ...(mode === 'signal' ? ['task'] : [])]
  const ports = new Map<string, number>()
  return { child, stderr: () => stderr, exited,
    async ready() {
      await vi.waitFor(async () => {
        for (const name of names) ports.set(name, JSON.parse(await readFile(resolve(root, name + '.json'), 'utf8')).port)
      }, { timeout: 5000 })
    },
    async drained() {
      for (const name of names) {
        expect(await readFile(resolve(root, name + '.stopped'), 'utf8'), name).toBe('drained')
        await expect(fetch(`http://127.0.0.1:${ports.get(name)}`)).rejects.toThrow()
      }
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await exited
    } }
}
it('任一开发子进程失败，真实其它进程及孙进程均退出且排空', async () => {
  const f = await fixture('failure')
  try {
    await f.ready(); expect(await f.exited).toBe(1); await f.drained()
    expect(f.stderr()).toContain('Development process failed')
    expect(f.stderr()).not.toContain('TEST_DATABASE_URL')
  } finally { await f.close() }
})
it('重复SIGTERM停止真实三服务及孙进程，不把用户停止当程序失败', async () => {
  const f = await fixture('signal')
  try {
    await f.ready(); f.child.kill('SIGTERM'); f.child.kill('SIGTERM')
    expect(await f.exited).toBe(0); await f.drained()
    expect(f.stderr()).not.toContain('Development process failed')
  } finally { await f.close() }
})
