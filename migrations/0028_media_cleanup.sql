-- 持久保留来源快照和物理目标；本迁移不使能认领、执行或对象回收。
CREATE TABLE media_cleanup_operations (
  id TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved',
  created_at TEXT NOT NULL,
  source_id TEXT,
  report_id TEXT UNIQUE,
  action TEXT,
  admin_id TEXT,
  resolution_note TEXT,
  source_upload_id TEXT,
  source_user_id TEXT,
  source_r2_key TEXT,
  source_sha256 TEXT,
  source_upload_expired_at TEXT,
  sha256 TEXT,
  prepared_at TEXT,
  completed_at TEXT,
  last_attempt_at TEXT,
  CONSTRAINT media_cleanup_operation_kind_check CHECK (kind IN ('takedown', 'retention_upload', 'retention_output')),
  CONSTRAINT media_cleanup_operation_status_check CHECK (status IN ('reserved', 'prepared', 'completed')),
  CONSTRAINT media_cleanup_operation_action_check CHECK (action IN ('remove', 'reject'))
);
CREATE INDEX idx_media_cleanup_pending ON media_cleanup_operations(status, last_attempt_at, created_at);

-- 只引用清理计划；业务来源删除不能级联丢失已捕获的目标和通知/退款资格。
CREATE TABLE media_cleanup_targets (
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  r2_key TEXT,
  poster_key TEXT,
  refund_required INTEGER NOT NULL DEFAULT 0,
  notify_owner INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (operation_id, kind, target_id),
  CONSTRAINT media_cleanup_target_operation_fk FOREIGN KEY (operation_id) REFERENCES media_cleanup_operations(id) ON DELETE NO ACTION,
  CONSTRAINT media_cleanup_target_kind_check CHECK (kind IN ('upload', 'generation')),
  CONSTRAINT media_cleanup_refund_required_check CHECK (refund_required IN (0, 1)),
  CONSTRAINT media_cleanup_notify_owner_check CHECK (notify_owner IN (0, 1))
);

-- revision供后继CAS推进，避免游标回到同值时旧观察覆盖新分页进度。
CREATE TABLE media_gc_state (
  prefix TEXT NOT NULL PRIMARY KEY,
  cursor TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT media_gc_prefix_check CHECK (prefix IN ('uploads/', 'outputs/')),
  CONSTRAINT media_gc_revision_check CHECK (revision >= 0)
);
INSERT INTO media_gc_state(prefix) VALUES ('uploads/'), ('outputs/');
