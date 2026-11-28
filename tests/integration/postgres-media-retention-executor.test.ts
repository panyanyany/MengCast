import { executeMediaRetention } from '../../src/server/media-retention-executor'
import { registerMediaRetentionExecutorContract } from './media-retention-executor-contract'

/** 同一合同只装配实际PG query/finish与受控单键对象能力。 */
registerMediaRetentionExecutorContract('postgres', deps => (id, now) => executeMediaRetention(deps, id, now))
