import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { initialSubmissionContract } from './submission-initial-contract'

// 同一组合同只换真实原生factory；本叶不把D1 batch伪装成PostgreSQL交互事务。
initialSubmissionContract('d1', h => createD1GenerationSubmissionStore(h.d1!))
