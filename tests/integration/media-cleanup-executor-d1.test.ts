import { executeMediaCleanup } from '../../src/server/media-cleanup-executor'
import { registerMediaCleanupExecutorContract } from './media-cleanup-executor-contract'

/** 同一共享合同注册真实D1依赖，保留全部原生退款、写回与对象边界。 */
registerMediaCleanupExecutorContract('d1', deps => (id, now) => executeMediaCleanup(deps, id, now))
