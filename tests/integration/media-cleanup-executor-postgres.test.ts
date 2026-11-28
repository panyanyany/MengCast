import { executeMediaCleanup } from '../../src/server/media-cleanup-executor'
import { registerMediaCleanupExecutorContract } from './media-cleanup-executor-contract'

/** 同一共享合同注册真实PostgreSQL依赖，不伪造D1或替换查询结果。 */
registerMediaCleanupExecutorContract('postgres', deps => (id, now) => executeMediaCleanup(deps, id, now))
