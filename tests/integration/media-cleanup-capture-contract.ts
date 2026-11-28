import { describe, expect, it } from 'vitest'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import type { MediaCleanupCaptureStore, MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

type Harness = Awaited<ReturnType<typeof createBusinessHarness>>
export type CaptureFactory = (h: Harness, observe?: (error: unknown) => void) => MediaCleanupCaptureStore
const command = { operationId: 'op', sha256: 'hash', now: '2026-capture' }
const operation: MediaCleanupOperationRow = {
  id: 'op', kind: 'takedown', status: 'reserved', created_at: '2026', report_id: 'report', action: 'remove', admin_id: 'admin', resolution_note: "原说明'😀",
  source_id: 'source', source_upload_id: 'upload', source_user_id: 'owner', source_r2_key: 'uploads/原图', source_sha256: 'hash', source_upload_expired_at: null,
  sha256: 'hash', prepared_at: null, completed_at: null, last_attempt_at: null,
}

/** 双库共用真实业务夹具；资金通过原生流水入口建立，不直接改余额或批次。 */
async function setup(backend: BusinessBackend, factory: CaptureFactory) {
  const h = await createBusinessHarness(backend)
  const markers = (n: number) => Array.from({ length: n }, (_, i) => backend === 'd1' ? '?' : `$${i + 1}`).join(',')
  await h.seed({ userId: 'owner', orderId: 'order', generationId: 'source' })
  await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'twin' })
  for (const entry of [
    { userId: 'owner', delta: 20, reason: 'admin_adjust', idempotencyKey: 'fixture:grant' },
    { userId: 'owner', delta: -10, reason: 'generation', refId: 'source', idempotencyKey: 'generation:source' },
  ] satisfies LedgerEntry[]) {
    if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
    else await postPostgresLedger(h.pool!, entry)
  }
  for (const [id, user, hash, expired] of [['upload', 'owner', 'hash', null], ['twin-upload', 'other', 'hash', null], ['old-upload', 'other', 'hash', 'old'], ['unrelated', 'other', 'different', null], ['null-upload', 'other', null, null]]) {
    await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,sha256,expired_at) VALUES (${markers(8)})`, [id, user, `uploads/${id === 'upload' ? '原图' : id}`, 'image/png', 8, '2026', hash, expired])
  }
  await h.database.execute("UPDATE generations SET upload_id='twin-upload',status='processing' WHERE id='twin'")
  for (const [id, upload, status, output, poster, removed] of [
    ['old', 'old-upload', 'succeeded', "outputs/旧'片", null, null], ['silent', 'twin-upload', 'failed', null, 'poster-only', null],
    ['empty', 'twin-upload', 'failed', '', null, null], ['removed', 'twin-upload', 'processing', 'existing', null, 'prior'],
    ['isolated', 'unrelated', 'queued', null, null, null], ['null-gen', 'null-upload', 'queued', null, null, null],
  ]) {
    await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,output_r2_key,share_poster_key,removed_at,created_at,updated_at)
      VALUES (${markers(14)})`, [id, 'other', 'style', 'short', 5, 0, upload, 'mock', status, output, poster, removed, '2026', '2026'])
  }
  await h.database.execute("INSERT INTO takedown_requests(id,reporter_name,reporter_email,content_ref,reason,due_at,created_at) VALUES ('report','r','r@example.com','ref','copyright','2027','2026')")
  await h.database.execute(`INSERT INTO media_cleanup_operations(${Object.keys(operation).join(',')}) VALUES (${markers(Object.keys(operation).length)})`, Object.values(operation))
  return { ...h, store: factory(h) }
}

/** 比较全部受影响表，约束或一致性错误必须零写；财务另行保持全行不动。 */
async function snapshot(h: Harness, tables = ['media_cleanup_operations', 'media_cleanup_targets', 'blocked_media', 'uploads', 'generations']) {
  const result = []
  for (const table of tables) result.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1,2`))
  return result
}
const untouchedTables = ['users', 'orders', 'credit_ledger', 'credit_grants', 'credit_allocations', 'takedown_requests', 'admin_audit', 'email_outbox']

/** 使用独立完整行期望验证分类；历史NULL不得根据当前来源重新推断。 */
function expectedTargets(capturedLive: 0 | 1 | null) {
  return [
    { operation_id: 'op', kind: 'generation', target_id: 'empty', user_id: 'other', r2_key: '', poster_key: null, refund_required: 0, notify_owner: 0, captured_live: capturedLive },
    { operation_id: 'op', kind: 'generation', target_id: 'old', user_id: 'other', r2_key: "outputs/旧'片", poster_key: null, refund_required: 0, notify_owner: 1, captured_live: capturedLive },
    { operation_id: 'op', kind: 'generation', target_id: 'silent', user_id: 'other', r2_key: null, poster_key: 'poster-only', refund_required: 0, notify_owner: 0, captured_live: capturedLive },
    { operation_id: 'op', kind: 'generation', target_id: 'source', user_id: 'owner', r2_key: null, poster_key: null, refund_required: 1, notify_owner: 1, captured_live: capturedLive },
    { operation_id: 'op', kind: 'generation', target_id: 'twin', user_id: 'other', r2_key: null, poster_key: null, refund_required: 1, notify_owner: 1, captured_live: capturedLive },
    { operation_id: 'op', kind: 'upload', target_id: 'twin-upload', user_id: 'other', r2_key: 'uploads/twin-upload', poster_key: null, refund_required: 0, notify_owner: 0, captured_live: capturedLive },
    { operation_id: 'op', kind: 'upload', target_id: 'upload', user_id: 'owner', r2_key: 'uploads/原图', poster_key: null, refund_required: 0, notify_owner: 0, captured_live: capturedLive },
  ]
}

/** 注册共享持久结果合同；平台工厂只负责真实连接装配和原始错误观测。 */
export function registerMediaCleanupCaptureContract(backend: BusinessBackend, factory: CaptureFactory) {
  describe(`${backend}下架目标捕获合同`, () => {
    it('跨账号同hash/expired上传关联生成捕获，退款通知资格原值冻结且无财务副作用', async () => {
      const h = await setup(backend, factory)
      try {
        const before = await snapshot(h, untouchedTables)
        const originalGenerations = await h.database.query<Record<string, unknown>>('SELECT * FROM generations ORDER BY id')
        const originalUploads = await h.database.query<Record<string, unknown>>('SELECT * FROM uploads ORDER BY id')
        const result = await h.store.captureReport(command)
        expect(result.kind).toBe('prepared')
        expect(result.operation).toEqual({ ...operation, status: 'prepared', prepared_at: command.now })
        expect(result.targets).toEqual(expectedTargets(1))
        expect(await h.database.query('SELECT * FROM media_cleanup_targets ORDER BY kind,target_id')).toEqual(result.targets)
        expect(await h.database.query('SELECT * FROM blocked_media')).toEqual([{ sha256: 'hash', takedown_id: 'report', created_at: command.now }])
        expect(await h.database.query('SELECT id,expired_at FROM uploads ORDER BY id')).toEqual([
          { id: 'null-upload', expired_at: null }, { id: 'old-upload', expired_at: 'old' }, { id: 'twin-upload', expired_at: command.now }, { id: 'unrelated', expired_at: null }, { id: 'upload', expired_at: command.now },
        ])
        const generations = await h.database.query<{ id: string; removed_at: string | null }>('SELECT id,removed_at FROM generations ORDER BY id')
        expect(generations.filter(row => row.removed_at === command.now).map(row => row.id)).toEqual(['empty', 'old', 'silent', 'source', 'twin'])
        expect(generations.find(row => row.id === 'removed')?.removed_at).toBe('prior')
        // 除捕获行的逻辑标记外，状态、退款、次数、成本和所有原物理键均保持全行原值。
        expect(await h.database.query('SELECT * FROM generations ORDER BY id')).toEqual(originalGenerations.map(row =>
          ['empty', 'old', 'silent', 'source', 'twin'].includes(String(row.id)) ? { ...row, removed_at: command.now, updated_at: command.now } : row))
        expect(await h.database.query('SELECT * FROM uploads ORDER BY id')).toEqual(originalUploads.map(row =>
          ['upload', 'twin-upload'].includes(String(row.id)) ? { ...row, expired_at: command.now } : row))
        expect(await snapshot(h, untouchedTables)).toEqual(before)
      } finally { await h.close() }
    })
    for (const capturedLive of [null, 0, 1] as const) it(`prepared/completed历史分类${capturedLive}重放原样，忽略后来hash及新增范围`, async () => {
      const h = await setup(backend, factory)
      try {
        await h.database.execute("INSERT INTO blocked_media(sha256,takedown_id,created_at) VALUES ('hash',NULL,'prior')")
        const first = await h.store.captureReport(command)
        expect(first.kind).toBe('prepared')
        await h.database.execute(`UPDATE media_cleanup_targets SET captured_live=${backend === 'd1' ? '?' : '$1'}`, [capturedLive])
        await h.database.execute("UPDATE uploads SET sha256='hash' WHERE id='unrelated'")
        for (const status of ['prepared', 'completed']) {
          await h.database.execute(`UPDATE media_cleanup_operations SET status='${status}'`)
          const before = await snapshot(h)
          expect(await h.store.captureReport({ ...command, sha256: 'different', now: 'later' })).toEqual({ kind: 'existing', operation: { ...operation, status, prepared_at: command.now }, targets: expectedTargets(capturedLive) })
          expect(await snapshot(h)).toEqual(before)
        }
        expect(await h.database.query('SELECT * FROM blocked_media')).toEqual([{ sha256: 'hash', takedown_id: null, created_at: 'prior' }])
      } finally { await h.close() }
    })
    for (const hash of [null, 'calculated']) it(`原未知hash可保留或补充${hash}，不匹配其它NULL上传`, async () => {
      const h = await setup(backend, factory)
      try {
        await h.database.execute('UPDATE media_cleanup_operations SET sha256=NULL,source_sha256=NULL')
        await h.database.execute("UPDATE uploads SET sha256=NULL WHERE id='upload'")
        const result = await h.store.captureReport({ ...command, sha256: hash })
        expect(result.operation.sha256).toBe(hash)
        expect(result.operation.source_sha256).toBeNull()
        expect(result.targets.map(row => row.target_id)).toEqual(['source', 'upload'])
        expect(await h.database.query('SELECT sha256 FROM blocked_media')).toEqual(hash === null ? [] : [{ sha256: hash }])
      } finally { await h.close() }
    })
    for (const missing of ['none', 'key', 'user', 'expired']) it(`来源已删按冻结快照补目标，缺失边界=${missing}`, async () => {
      const h = await setup(backend, factory)
      try {
        await h.database.execute("DELETE FROM generations WHERE id='source'")
        await h.database.execute("DELETE FROM uploads WHERE id='upload'")
        if (missing === 'key') await h.database.execute('UPDATE media_cleanup_operations SET source_r2_key=NULL')
        if (missing === 'user') await h.database.execute('UPDATE media_cleanup_operations SET source_user_id=NULL')
        if (missing === 'expired') await h.database.execute("UPDATE media_cleanup_operations SET source_upload_expired_at='prior'")
        const result = await h.store.captureReport(command)
        expect(result.targets.filter(row => row.target_id === 'upload')).toEqual(missing === 'none' ? [{ operation_id: 'op', kind: 'upload', target_id: 'upload', user_id: 'owner', r2_key: 'uploads/原图', poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 0 }] : [])
        expect(result.operation.status).toBe('prepared')
      } finally { await h.close() }
    })
    for (const change of ['command', 'source', 'missing', 'kind', 'action'] as const) it(`${change}不一致明确抛错且所有表零写`, async () => {
      const h = await setup(backend, factory)
      try {
        if (change === 'source') await h.database.execute("UPDATE uploads SET sha256='changed' WHERE id='upload'")
        if (change === 'kind') await h.database.execute("UPDATE media_cleanup_operations SET kind='retention_upload'")
        if (change === 'action') await h.database.execute("UPDATE media_cleanup_operations SET action='reject'")
        const before = await snapshot(h)
        await expect(h.store.captureReport({ ...command, operationId: change === 'missing' ? 'missing' : 'op', sha256: change === 'command' ? 'changed' : 'hash' })).rejects.toThrow()
        expect(await snapshot(h)).toEqual(before)
      } finally { await h.close() }
    })
    for (const kind of ['check', 'unique', 'target_pk'] as const) it(`未知真实尾${kind}原对象stack及整批回滚`, async () => {
      const h = await setup(backend, factory)
      try {
        if (kind === 'target_pk') await h.database.execute("INSERT INTO media_cleanup_targets(operation_id,kind,target_id,user_id) VALUES ('op','generation','source','owner')")
        else {
          await h.database.execute('CREATE TABLE capture_tail(ok INTEGER CONSTRAINT capture_tail_check CHECK(ok=1), marker TEXT UNIQUE)')
          if (kind === 'unique') await h.database.execute("INSERT INTO capture_tail VALUES (1,'duplicate')")
          const body = `INSERT INTO capture_tail VALUES (${kind === 'check' ? 0 : 1},'duplicate');`
          if (backend === 'd1') await h.database.execute(`CREATE TRIGGER capture_tail AFTER UPDATE ON media_cleanup_operations BEGIN ${body} END`)
          else {
            await h.database.execute(`CREATE FUNCTION capture_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`)
            await h.database.execute('CREATE TRIGGER capture_tail AFTER UPDATE ON media_cleanup_operations FOR EACH ROW EXECUTE FUNCTION capture_tail()')
          }
        }
        let original: unknown, originalStack: string | undefined
        const store = factory(h, error => { original = error; originalStack = error instanceof Error ? error.stack : undefined }), before = await snapshot(h), finance = await snapshot(h, untouchedTables)
        const error: unknown = await store.captureReport(command).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original)
        expect((error as Error).stack).toBe(originalStack)
        expect(originalStack).toBeTruthy()
        expect(await snapshot(h)).toEqual(before)
        expect(await snapshot(h, untouchedTables)).toEqual(finance)
      } finally { await h.close() }
    })
  })
}
