import type { Pool } from 'pg'
import type { StorageCapability } from '../contracts'
import type { MediaRetentionDependencies } from '../../media-retention'
import { createD1MediaRetentionCandidateStore } from './d1-media-retention-candidate-store'
import { createPostgresMediaRetentionCandidateStore } from './postgres-media-retention-candidate-store'
import { createD1MediaRetentionRecoveryStore } from './d1-media-retention-recovery-store'
import { createPostgresMediaRetentionRecoveryStore } from './postgres-media-retention-recovery-store'
import { createD1MediaRetentionUploadStore } from './d1-media-retention-upload-store'
import { createPostgresMediaRetentionUploadStore } from './postgres-media-retention-upload-store'
import { createD1MediaRetentionOutputStore } from './d1-media-retention-output-store'
import { createPostgresMediaRetentionOutputStore } from './postgres-media-retention-output-store'
import { createD1MediaRetentionFinishStore } from './d1-media-retention-finish-store'
import { createPostgresMediaRetentionFinishStore } from './postgres-media-retention-finish-store'
import { createD1MediaCleanupQueryStore, createPostgresMediaCleanupQueryStore } from './media-cleanup-query-store'

/** Workers装配只选择D1原生能力，用户范围同时用于恢复与新候选。 */
export function createD1MediaRetention(db: D1Database, objects: Pick<StorageCapability, 'delete'>,
  options: { userId?: string } = {}): MediaRetentionDependencies {
  return { ...options, candidates: createD1MediaRetentionCandidateStore(db),
    recovery: createD1MediaRetentionRecoveryStore(db, options), upload: createD1MediaRetentionUploadStore(db),
    output: createD1MediaRetentionOutputStore(db), executor: { objects,
      query: createD1MediaCleanupQueryStore(db), finish: createD1MediaRetentionFinishStore(db) } }
}

/** VPS装配真正PostgreSQL事务；不借用D1句柄或改写SQL。 */
export function createPostgresMediaRetention(pool: Pool, objects: Pick<StorageCapability, 'delete'>,
  options: { userId?: string } = {}): MediaRetentionDependencies {
  return { ...options, candidates: createPostgresMediaRetentionCandidateStore(pool),
    recovery: createPostgresMediaRetentionRecoveryStore(pool, options), upload: createPostgresMediaRetentionUploadStore(pool),
    output: createPostgresMediaRetentionOutputStore(pool), executor: { objects,
      query: createPostgresMediaCleanupQueryStore(pool), finish: createPostgresMediaRetentionFinishStore(pool) } }
}
