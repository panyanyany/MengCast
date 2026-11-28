import { createServer, connect, type Socket } from 'node:net'
import { once } from 'node:events'

// 只解析真实ioredis发送的RESP2数组/二进制bulk；不把TCP分片当完整命令。
function frame(buffer: Buffer): { bytes: number; args: Buffer[] } | null {
  let offset = 0
  const line = () => {
    const end = buffer.indexOf('\r\n', offset)
    if (end < 0) return null
    const value = buffer.subarray(offset, end).toString('ascii'); offset = end + 2; return value
  }
  const header = line(); if (header === null) return null
  if (!/^\*[1-9]\d*$/.test(header)) throw new Error('Expected RESP command array')
  const count = Number(header.slice(1)); if (count > 100000) throw new Error('RESP array too large')
  const args: Buffer[] = []
  for (let index = 0; index < count; index++) {
    const bulk = line(); if (bulk === null) return null
    if (!/^\$\d+$/.test(bulk)) throw new Error('Expected RESP bulk argument')
    const length = Number(bulk.slice(1)); if (length > 16*1024*1024) throw new Error('RESP argument too large')
    if (buffer.length < offset + length + 2) return null
    args.push(buffer.subarray(offset, offset+length)); offset += length
    if (buffer[offset++] !== 13 || buffer[offset++] !== 10) throw new Error('Invalid RESP bulk terminator')
  }
  return { bytes: offset, args }
}
export async function openRedisCommandGate(redisUrl: string, project: string) {
  const target = new URL(redisUrl)
  if (target.hostname !== '127.0.0.1' || target.protocol !== 'redis:' || !project) throw new Error('Invalid isolated gate target')
  const sockets = new Set<Socket>(), failures: unknown[] = []
  let arm: { kind: 'submit'|'poll'; generationId?: string; resolve(value: GateEvidence): void } | undefined
  let held: { front: Socket; back: Socket; raw: Buffer; tail: Buffer; evidence: GateEvidence } | undefined
  const prefix = `video-${project}:video:`
  const track = (socket: Socket) => {
    sockets.add(socket); socket.setNoDelay(true)
    socket.on('error', error => failures.push(error)); socket.once('close', () => sockets.delete(socket)); return socket
  }
  const server = createServer(front => {
    track(front); const back = track(connect({ host:'127.0.0.1',port:Number(target.port) }))
    let pending = Buffer.alloc(0)
    back.pipe(front)
    front.on('data', chunk => {
      try {
        pending = Buffer.concat([pending, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
        while (pending.length) {
          const parsed = frame(pending); if (!parsed) break
          const raw = pending.subarray(0,parsed.bytes); pending = pending.subarray(parsed.bytes)
          const [command, , keyCount] = parsed.args.map(value=>value.toString())
          const count = Number(keyCount), keys=parsed.args.slice(3,3+count).map(value=>value.toString())
          const isQueueLua = ['EVAL','EVALSHA'].includes(command.toUpperCase()) && Number.isSafeInteger(count)
            && count > 0 && keys.every(key=>key.startsWith(prefix))
          let message: {kind:string;generationId:string} | undefined
          if (arm && isQueueLua) for (const argument of parsed.args.slice(3+count)) {
            // 只对形状吻合的JSON payload解码；二进制msgpack参数原字节转发。
            if (argument[0] !== 123) continue
            let candidate: unknown
            try { candidate=JSON.parse(argument.toString()) } catch { continue }
            if (candidate && typeof candidate === 'object' && 'kind' in candidate && 'generationId' in candidate
              && typeof candidate.kind==='string' && typeof candidate.generationId==='string'
              && Object.keys(candidate).sort().join(',')==='generationId,kind') message=candidate as typeof message
          }
          if (arm && message?.kind===arm.kind && (!arm.generationId || arm.generationId===message.generationId)) {
            if (held) throw new Error('Only one command may be held')
            const evidence={command:command.toUpperCase(),keys,kind:message.kind,generationId:message.generationId,
              forwarded:false as const,frameBytes:raw.length}
            held={front,back,raw,tail:pending,evidence}; pending=Buffer.alloc(0); front.pause()
            const reached=arm.resolve; arm=undefined; reached(evidence); return
          }
          back.write(raw)
        }
      } catch(error) { failures.push(error); front.destroy(); back.destroy() }
    })
    front.once('close',()=>back.destroy()); back.once('close',()=>front.destroy())
  })
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  const address=server.address(); if (!address || typeof address==='string') throw new Error('Missing gate address')
  const proxy=new URL(target);proxy.port=String(address.port)
  return { url:proxy.toString(), failures,
    arm(kind:'submit'|'poll',generationId?:string) {
      if(arm || held) throw new Error('Gate already armed')
      return new Promise<GateEvidence>(resolve=>{arm={kind,generationId,resolve}})
    },
    held:()=>held?.evidence,
    // kill已被观察后才丢弃尚未送出的命令，绝不release后声称命令未写入。
    discard() { if(!held) throw new Error('No held command');held.front.destroy();held.back.destroy();held=undefined },
    async close() { for(const socket of sockets) socket.destroy();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())) },
  }
}
export type GateEvidence={command:string;keys:string[];kind:string;generationId:string;forwarded:false;frameBytes:number}
