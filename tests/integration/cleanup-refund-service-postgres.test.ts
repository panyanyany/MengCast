import { verifyCleanupRefund } from '../../src/server/cleanup-refund'
import { registerCleanupRefundServiceContract } from './cleanup-refund-service-contract'

/** 同一共享合同只接真实原生依赖，注册不替换结果或财务行为。 */
registerCleanupRefundServiceContract('postgres', dependencies => (target, now) => verifyCleanupRefund(dependencies, target, now))
