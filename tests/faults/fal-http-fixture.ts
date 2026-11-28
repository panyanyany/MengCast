import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'

/** HTTP服务端真实接收付费请求体；只提供合成Fal协议，不替换产品解析/持久化。 */
export async function openFalHttpFixture() {
  const submissions: {requestId:string;generationId:string;bodyShaInput:string}[]=[]
  const statusReads: string[]=[], failures: unknown[]=[]
  let releasePost: (()=>void)|undefined, postReached: ((entry:typeof submissions[number])=>void)|undefined
  const server=createServer(async(request,response)=>{
    try {
    const url=new URL(request.url!,'http://fixture')
    response.setHeader('Content-Type','application/json')
    if(request.method==='POST') {
      if(request.headers.authorization!=='Key e3-synthetic-fal-key') { response.writeHead(401);response.end('{}');return }
      const chunks:Buffer[]=[];for await(const chunk of request) chunks.push(Buffer.from(chunk))
      const body=Buffer.concat(chunks).toString(), parsed=JSON.parse(body)
      if(!parsed.image_url || !parsed.video_url || !parsed.resolution) throw new Error('Invalid actual Fal body')
      const webhook=new URL(url.searchParams.get('fal_webhook')!), generationId=webhook.searchParams.get('gen')!
      const entry={requestId:'e3-'+randomUUID(),generationId,bodyShaInput:body};submissions.push(entry)
      const blocked=new Promise<void>(resolve=>{releasePost=resolve});postReached?.(entry)
      await blocked
      const base=`https://queue.fal.run/e3/requests/${entry.requestId}`
      response.end(JSON.stringify({request_id:entry.requestId,status_url:base+'/status',response_url:base+'/result'}));return
    }
    const match=url.pathname.match(/^\/e3\/requests\/([^/]+)\/status$/)
    if(request.method==='GET' && match) { statusReads.push(match[1]!);response.end(JSON.stringify({status:'IN_PROGRESS'}));return }
    response.writeHead(404);response.end('{}')
    } catch(error) { failures.push(error);response.writeHead(500);response.end('{}') }
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const address=server.address();if(!address || typeof address==='string')throw new Error('Missing Fal fixture port')
  return {origin:`http://127.0.0.1:${address.port}`,submissions,statusReads,failures,
    nextPost:()=>new Promise<typeof submissions[number]>(resolve=>{postReached=resolve}),
    releasePost(){if(!releasePost)throw new Error('No pending Fal response');releasePost();releasePost=undefined},
    async close(){releasePost?.();server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))},
  }
}
