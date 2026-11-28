import { createAdminTakedownActionRoutes } from '../../src/server/admin-routes/takedowns'
import { registerAdminTakedownResolutionHttpActionContract } from './admin-takedown-resolution-http-action-contract'
import { registerAdminTakedownResolutionHttpRecoveryContract } from './admin-takedown-resolution-http-recovery-contract'

// 同一真实动作工厂接受完整原生双库能力，不替换领域行为或SQL。
registerAdminTakedownResolutionHttpActionContract('postgres', createAdminTakedownActionRoutes)
registerAdminTakedownResolutionHttpRecoveryContract('postgres', createAdminTakedownActionRoutes)
