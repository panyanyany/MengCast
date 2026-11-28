import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { createTestHarness } from 'wrangler'

/** 独立workerd与R2绑定证明FixedLengthStream和条件失败取消，不使用Node流替身。 */
it('R2实际条件覆盖和range，旧ETag不覆盖且不悬挂', async () => {
  const directory = await mkdtemp(join(tmpdir(),'output-r2-'))
  let harness: ReturnType<typeof createTestHarness> | undefined
  try {
    const adapter = resolve('src/server/platform/cloudflare-output-storage.ts')
    await writeFile(join(directory,'main.ts'), `import { createR2OutputStorage } from ${JSON.stringify(adapter)};
export default { async fetch(_request,env) {
 const objects=createR2OutputStorage(env.MEDIA);
 await env.MEDIA.put('out',new Uint8Array([1,2,3]));
 const old=await objects.head('out');
 const range=await objects.read('out',old.etag,{offset:1,length:1});
 const part=[...new Uint8Array(await new Response(range.body).arrayBuffer())];
 const saved=await objects.replace('out',old.etag,new Blob([new Uint8Array([4,5])]).stream(),2);
 const stale=await objects.replace('out',old.etag,new Blob([new Uint8Array([6])]).stream(),1);
 const current=await objects.head('out');await env.MEDIA.delete('out');
 const deleted=await objects.replace('out',current.etag,new Blob([new Uint8Array([7])]).stream(),1);
 return Response.json({part,saved,stale,deleted,absent:(await objects.head('out'))===null});
}};`)
    const configPath = join(directory,'wrangler.json')
    await writeFile(configPath,JSON.stringify({ name: 'output-r2-test',main: 'main.ts',compatibility_date: '2026-06-19',r2_buckets: [{ binding: 'MEDIA',bucket_name: 'output-test' }] }))
    harness = createTestHarness({ workers: [{ configPath }] })
    await harness.listen()
    const response = await harness.getWorker().fetch('/')
    expect(await response.json()).toEqual({ part: [2],saved: true,stale: false,deleted: false,absent: true })
  } finally { await harness?.close(); await rm(directory,{ recursive: true,force: true }) }
})
