import type { GenerationRow, UploadRow } from '../domain/rows'

/** 分享修改携带可信账户身份和固定命令时间，存储层再次限定所有者。 */
export interface GenerationOwnerCommand {
  userId: string
  generationId: string
  now: string
}
export interface SaveGenerationShareCommand extends GenerationOwnerCommand {
  shareId: string
  posterKey: string | null
}

/** 生成、分享和上传定位；分享写回原子复核本人、成功、成片存在且未移除/过期。 */
export interface GenerationAccessStore {
  listOwned(userId: string, limit: number, offset: number): Promise<GenerationRow[]>
  findOwned(id: string, userId: string): Promise<GenerationRow | null>
  findShared(shareId: string): Promise<GenerationRow | null>
  findUpload(id: string): Promise<UploadRow | null>
  /** 持久资格不再满足时零写并返回false，由服务保持404语义。 */
  saveShare(command: SaveGenerationShareCommand): Promise<boolean>
  revokeShare(command: GenerationOwnerCommand): Promise<boolean>
  deleteOwned(command: GenerationOwnerCommand): Promise<boolean>
}
