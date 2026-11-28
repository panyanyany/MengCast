import { Pool, type PoolClient } from 'pg'
import { capturePostgresFailure } from '../../postgres-diagnostics'

type ConnectCallback = Parameters<Pool['connect']>[0]

/** 在驱动的取连接入口采集诊断，保留原有排队、超时、查询与释放行为。 */
export class DiagnosticPostgresPool extends Pool {
  override connect(): Promise<PoolClient>
  override connect(callback: ConnectCallback): void
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    const startedAt = performance.now()
    /** 失败当下采集池状态，避免把其他并行请求结束后的状态写入日志。 */
    const capture = (error: unknown) => capturePostgresFailure(error, 'acquire', startedAt, {
      total: this.totalCount, idle: this.idleCount, waiting: this.waitingCount,
      max: this.options.max, connectionTimeoutMs: this.options.connectionTimeoutMillis,
    })
    if (callback) {
      // pg 的 pool.query 通过回调取连接，显式事务通过 Promise 取连接。
      return super.connect((error, client, release) => {
        if (error) capture(error)
        callback(error, client, release)
      })
    }
    return super.connect().catch(error => {
      capture(error)
      throw error
    })
  }
}
