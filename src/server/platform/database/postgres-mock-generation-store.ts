import type { MockGenerationStore } from '../../generations/mock-generation-store'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 原生单条UPDATE保旧资格；坏JSON由数据库原错报告，不以空对象兜底。 */
export function createPostgresMockGenerationStore(connection: PostgresConnection): MockGenerationStore {
  const db = createPostgresDatabase(connection)
  return { async armOwned(userId, generationId) {
    const result = await db.execute(`UPDATE generations SET provider_meta=
      CASE WHEN jsonb_typeof(provider_meta::jsonb)='object'
        THEN jsonb_set(jsonb_set(provider_meta::jsonb,'{mockOutcome}','null'::jsonb),'{readyAt}','0'::jsonb)::text
        ELSE (provider_meta::jsonb)::text END
      WHERE id=$1 AND user_id=$2 AND provider='mock' AND provider_meta IS NOT NULL`, [generationId, userId])
    return result.changes > 0
  } }
}
