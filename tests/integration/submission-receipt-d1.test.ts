import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { submissionReceiptContract } from './submission-receipt-contract'

// 共享合同使用真实D1批次，不给业务传fakeEnv。
submissionReceiptContract('d1', h => createD1SubmissionReceiptStore(h.d1!))
