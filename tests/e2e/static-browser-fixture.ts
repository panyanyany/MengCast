import { site } from '../../src/config/site'

/** 同一浏览器断言选真实运行时；只有种子和持久结果读取按数据库原生API分开。 */
export async function openStaticBrowserFixture(options: { google?: boolean } = {}) {
  const runtime = process.env.E2E_STATIC_RUNTIME ?? 'vps'
  if (runtime !== 'vps' && runtime !== 'workers') throw new Error('Invalid static browser runtime')
  const native = runtime === 'vps' ? await (await import('./static-native-fixture')).openStaticNativeFixture(options) : undefined
  const workers = runtime === 'workers' ? await (await import('./static-workers-fixture')).openStaticWorkersFixture(options) : undefined
  const fixture = native ?? workers
  if (!fixture) throw new Error('Static browser fixture missing')
  return { siteOrigin: fixture.siteOrigin, apiOrigin: fixture.apiOrigin, errors: fixture.errors, close: fixture.close,
    /** 实际媒体对象及数据库行；不通过HTTP伪造成功生成响应。 */
    async seedOutput(input: { id: string; userId: string; key: string; bytes: Uint8Array; now: string }) {
      const values = [input.id, input.userId, site.styles[0].id, site.durations[0].id, input.key, input.now]
      if (native) {
        await native.s3.storage.put(input.key, new Blob([new Uint8Array(input.bytes)]).stream(), 'video/mp4')
        await native.postgres.pool.query(`INSERT INTO generations
          (id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,output_r2_key,created_at,updated_at,completed_at)
          VALUES($1,$2,$3,$4,6,0,'historical-upload','succeeded','mock',$5,$6,$6,$6)`, values)
      } else if (workers) {
        await workers.env.MEDIA.put(input.key, input.bytes, { httpMetadata: { contentType: 'video/mp4' } })
        await workers.env.DB.prepare(`INSERT INTO generations
          (id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,output_r2_key,created_at,updated_at,completed_at)
          VALUES(?1,?2,?3,?4,6,0,'historical-upload','succeeded','mock',?5,?6,?6,?6)`).bind(...values).run()
      }
    },
    /** 截帧必须真实写入所选运行时对象存储。 */
    async readPoster(userId: string, id: string) {
      const key = `outputs/${userId}/${id}-share.jpg`
      if (native) return native.s3.objects.get(key) ?? null
      const object = await workers!.env.MEDIA.get(key)
      return object ? new Uint8Array(await object.arrayBuffer()) : null
    },
    /** 归因结果从实际订单表读取，不从请求参数回填期望值。 */
    async orderAttribution(userId: string) {
      if (native) return (await native.postgres.pool.query('SELECT source,medium,campaign FROM orders WHERE user_id=$1', [userId])).rows
      return (await workers!.env.DB.prepare('SELECT source,medium,campaign FROM orders WHERE user_id=?').bind(userId)
        .all<{ source: string; medium: string; campaign: string }>()).results
    },
  }
}
