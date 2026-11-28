-- 运营与合规数据保持原有弱引用；不新增级联删除，避免丢失审计、邮件和举报记录。
CREATE TABLE payment_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  order_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (provider, event_id)
);
CREATE INDEX idx_payment_events_status ON payment_events(status, created_at);
CREATE INDEX idx_payment_events_order ON payment_events(order_id, created_at);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expired_at TEXT,
  sha256 TEXT
);
CREATE INDEX idx_uploads_user ON uploads(user_id, created_at);
CREATE INDEX idx_uploads_created ON uploads(created_at);
CREATE INDEX idx_uploads_sha256 ON uploads(sha256);

CREATE TABLE contact_messages (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  email TEXT NOT NULL,
  topic TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_contact_status ON contact_messages(status, created_at);

CREATE TABLE admin_audit (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_admin_audit_created ON admin_audit(created_at);
CREATE INDEX idx_admin_audit_target ON admin_audit(target_type, target_id, created_at);

CREATE TABLE visit_stats (
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  medium TEXT NOT NULL,
  country TEXT NOT NULL,
  device TEXT NOT NULL,
  visits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, source, medium, country, device)
);

CREATE TABLE takedown_requests (
  id TEXT PRIMARY KEY,
  reporter_name TEXT NOT NULL,
  reporter_email TEXT NOT NULL,
  reporter_user_id TEXT,
  content_ref TEXT NOT NULL,
  generation_id TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('intimate', 'impersonation', 'minor', 'copyright', 'other')),
  details TEXT,
  is_depicted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'removed', 'rejected')),
  due_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  locale TEXT,
  reminder_stage INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_takedown_status ON takedown_requests(status, due_at);

CREATE TABLE blocked_media (
  sha256 TEXT PRIMARY KEY,
  takedown_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE email_outbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  template TEXT NOT NULL,
  to_email TEXT NOT NULL,
  user_id TEXT,
  locale TEXT NOT NULL DEFAULT 'en',
  params TEXT NOT NULL DEFAULT '{}',
  subject TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  provider_message_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX idx_email_outbox_due ON email_outbox(status, next_attempt_at);
CREATE INDEX idx_email_outbox_user ON email_outbox(user_id);
CREATE INDEX idx_email_outbox_created ON email_outbox(created_at);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,
  provider_subscription_id TEXT NOT NULL,
  provider_customer_id TEXT,
  plan_id TEXT NOT NULL,
  interval TEXT NOT NULL CHECK (interval IN ('month', 'year')),
  credits_per_month INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'canceled', 'expired')),
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  current_period_start TEXT,
  current_period_end TEXT,
  current_order_id TEXT,
  grants_done INTEGER NOT NULL DEFAULT 0,
  next_grant_at TEXT,
  state_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (provider, provider_subscription_id)
);
CREATE INDEX idx_subscriptions_user ON subscriptions(user_id, status);
CREATE INDEX idx_subscriptions_grant ON subscriptions(next_grant_at) WHERE next_grant_at IS NOT NULL;

CREATE TABLE deleted_accounts (
  email_hash TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
);
