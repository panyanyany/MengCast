import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

/** 在独立进程中跑真实 Wrangler，防止 SDK 的全局状态影响其他单元测试。 */
it('Worker 运行时保留 Node 解析后的密钥和优先级，并排除宿主凭据', () => {
  mkdirSync(resolve('.tmp'), { recursive: true })
  const root = mkdtempSync(resolve('.tmp/worker-environment-'))
  try {
    writeFileSync(resolve(root, 'worker.mjs'), `export default {fetch(r,env){return Response.json({app:env.APP_ENV,secret:env.SESSION_SECRET,file:env.FAL_KEY,native:env.DATABASE_URL??null,host:env.HOST_KIND??null})}}`)
    writeFileSync(resolve(root, 'wrangler.jsonc'), JSON.stringify({ name: 'environment-regression', main: 'worker.mjs', compatibility_date: '2026-10-01', vars: { APP_ENV: 'staging' } }))
    writeFileSync(resolve(root, '.env'), 'APP_ENV=production\nSESSION_SECRET=file$wrong\nFAL_KEY="literal$file#value"\nHOST_KIND=development-vps\nDATABASE_URL=private-native\n')
    const entry = resolve(root, 'check.mjs')
    writeFileSync(entry, `
import assert from 'node:assert/strict'
import { startProjectWorker } from ${JSON.stringify(pathToFileURL(resolve('scripts/worker-dev.ts')).href)}
import { readProjectEnvironment } from ${JSON.stringify(pathToFileURL(resolve('src/build/project-environment.ts')).href)}
import wrangler from 'wrangler'
import { redactWorkerSecrets } from ${JSON.stringify(pathToFileURL(resolve('src/build/worker-environment.ts')).href)}
const longValue = 'private-prefix-' + 'x'.repeat(200)
const printed = []
wrangler.unstable_printBindings({SESSION_SECRET:{type:'plain_text',value:longValue}}, {
  log: message => printed.push(redactWorkerSecrets(message, [longValue], ['SESSION_SECRET']))
})
assert(!printed.join('\\n').includes('private-prefix-'))
const input = readProjectEnvironment({APP_ENV:'development',SESSION_SECRET:'literal$process'}, ${JSON.stringify(resolve(root, '.env'))})
const worker = await startProjectWorker({config:${JSON.stringify(resolve(root, 'wrangler.jsonc'))},port:0,persistTo:false,inspectorPort:0}, input)
try {
  await worker.ready
  assert.deepEqual(await (await fetch(await worker.url)).json(), {app:'development',secret:'literal$process',file:'literal$file#value',native:null,host:null})
  console.log('environment-regression-passed')
} finally { await worker.dispose() }
`)
    const output = execFileSync(process.execPath, [entry], { encoding: 'utf8', timeout: 45_000, stdio: 'pipe' })
    expect(output).toContain('environment-regression-passed')
    expect(output).not.toMatch(/literal\$process|literal\$file|private-native/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 50_000)
