import { prepareMediaCleanup } from '../../src/server/media-cleanup-prepare'
import { registerMediaCleanupPrepareContract } from './media-cleanup-prepare-contract'

/** 同一合同注册真实D1能力，保持冻结来源、原生捕获和外部get边界。 */
registerMediaCleanupPrepareContract('d1', deps => (id, now) => prepareMediaCleanup(deps, id, now))
