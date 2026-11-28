import { expect, it } from 'vitest'
import { recoverStaleJobs } from '../../src/server/job-recovery'
import { createPostgresJobRecoveryStore } from '../../src/server/platform/database/postgres-job-recovery-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import type { VideoJobMessage } from '../../src/server/platform/queue'
import { setupInitialSubmission, initialPlan } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

for (const provider of ['nanoapi', 'yir'] as const) for (const phase of ['prepared', 'accepted', 'inflight', 'unknown', 'retired', 'mismatch'] as const) {
  it(`实际PG ${provider}/${phase}只恢复原持久许可，不改十九表或猜新计划`, async () => {
    const h = await setupInitialSubmission('postgres', provider === 'yir')
    try {
      const now = Date.parse('2035-06-01T01:00:00.000Z'), recent = '2035-06-01T00:30:00.000Z'
      await h.database.execute("UPDATE generations SET provider=$1 WHERE id='generation'", [provider])
      const plan = { ...initialPlan(provider === 'yir'), provider }
      expect((await createPostgresGenerationSubmissionStore(h.pool!).prepare(plan)).kind).toBe('prepared')
      // 显式安排已持久但尚未应用live request的历史窗口，不以SQL冒运行入口。
      if (phase === 'retired') await h.database.execute("UPDATE generation_submissions SET retired_at=$1,endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL", [recent])
      else if (phase === 'mismatch') await h.database.execute("UPDATE generations SET provider='fal' WHERE id='generation'")
      else if (phase !== 'prepared') await h.database.execute(`UPDATE generation_submissions SET phase=$1,claim_token='claim',
        request_id=$2,result_meta=$3,accepted_at=$4`, [phase, phase === 'accepted' ? 'remote' : null,
        phase === 'accepted' ? '{}' : null, phase === 'accepted' ? recent : null])
      await h.database.execute("UPDATE generations SET status='processing',attempts=1,created_at=$1,updated_at=$2 WHERE id='generation'", [recent, '2035-06-01T00:54:59.999Z'])
      await h.database.execute("UPDATE generations SET updated_at=$1 WHERE id='other-generation'", [new Date(now).toISOString()])
      async function snapshot() {
        return { ...await recoveryStoreSnapshot(h), generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
          generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') }
      }
      const before = await snapshot(), messages: VideoJobMessage[] = [], unknown: string[] = []
      expect(Object.keys(before)).toHaveLength(19)
      await recoverStaleJobs({ store: createPostgresJobRecoveryStore(h.pool!),
        async enqueue(message) { messages.push(message) }, async fail() { throw new Error('Outside recent recovery contract') },
        reportUnknown(id, selected) { unknown.push(`${selected}:${id}`) } }, now)
      const permitted = phase === 'prepared' || phase === 'accepted'
      expect(messages).toEqual(permitted ? [{ kind: 'submit', generationId: 'generation' }] : [])
      expect(unknown).toEqual(permitted ? [] : [`${phase === 'mismatch' ? 'fal' : provider}:generation`])
      expect(await snapshot()).toEqual(before)
    } finally { await h.close() }
  })
}
