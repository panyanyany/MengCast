import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { submissionReceiptContract } from './submission-receipt-contract'

// 同一收据合同运行真实PostgreSQL事务，不伪装D1。
submissionReceiptContract('postgres', h => createPostgresSubmissionReceiptStore(h.pool!))
