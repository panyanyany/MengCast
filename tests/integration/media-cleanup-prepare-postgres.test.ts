import { prepareMediaCleanup } from '../../src/server/media-cleanup-prepare'
import { registerMediaCleanupPrepareContract } from './media-cleanup-prepare-contract'

/** 同一合同注册真实PG能力，不用D1外壳替代原生事务与资格核验。 */
registerMediaCleanupPrepareContract('postgres', deps => (id, now) => prepareMediaCleanup(deps, id, now))
