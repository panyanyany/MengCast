import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { registerMediaRetentionUploadContract } from './media-retention-upload-contract'

registerMediaRetentionUploadContract('d1', native => {
  if (!native.d1) throw new Error('D1 retention contract requires a real D1 handle')
  return createD1MediaRetentionUploadStore(native.d1)
})
