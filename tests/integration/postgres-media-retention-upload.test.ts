import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { registerMediaRetentionUploadContract } from './media-retention-upload-contract'

registerMediaRetentionUploadContract('postgres', native => {
  if (!native.pool) throw new Error('PostgreSQL retention contract requires a real pool')
  return createPostgresMediaRetentionUploadStore(native.pool)
})
