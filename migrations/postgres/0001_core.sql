-- 保留领域行的 ISO 时间字符串和整数标记，避免驱动自动转 Date 或布尔值改变共用 DTO。
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  avatar_url TEXT,
  google_sub TEXT UNIQUE,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned', 'deleted')),
  credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
  locale TEXT,
  country TEXT,
  signup_source TEXT,
  signup_medium TEXT,
  signup_campaign TEXT,
  signup_device TEXT,
  attribution TEXT,
  referral_code TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE UNIQUE INDEX idx_users_referral_code ON users(referral_code);
CREATE INDEX idx_users_created ON users(created_at);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- 订单保留账户引用，注销采用匿名化；订阅表在后续迁移建立。
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,
  package_id TEXT NOT NULL,
  credits INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'refunded', 'failed', 'canceled')),
  provider_session_id TEXT,
  provider_order_id TEXT,
  provider_payment_id TEXT,
  paid_amount TEXT,
  paid_currency TEXT,
  paid_amount_cents INTEGER,
  refunded_amount_cents INTEGER NOT NULL DEFAULT 0,
  refunded_credits INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  medium TEXT,
  campaign TEXT,
  country TEXT,
  device TEXT,
  attribution TEXT,
  created_at TEXT NOT NULL,
  paid_at TEXT,
  refunded_at TEXT,
  updated_at TEXT NOT NULL,
  last_reconciled_at TEXT,
  subscription_id TEXT
);
CREATE INDEX idx_orders_user ON orders(user_id, created_at);
CREATE INDEX idx_orders_status ON orders(status, created_at);
CREATE INDEX idx_orders_provider_payment ON orders(provider, provider_payment_id);
CREATE INDEX idx_orders_paid_at ON orders(paid_at);
CREATE INDEX idx_orders_source ON orders(source, created_at);
CREATE INDEX idx_orders_subscription ON orders(subscription_id, created_at);

CREATE TABLE generations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template_id TEXT NOT NULL,
  duration_id TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL,
  credits_cost INTEGER NOT NULL,
  upload_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
  provider TEXT NOT NULL,
  provider_request_id TEXT,
  provider_meta TEXT,
  output_r2_key TEXT,
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  refunded INTEGER NOT NULL DEFAULT 0,
  provider_cost_cents INTEGER,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  expired_at TEXT,
  removed_at TEXT,
  share_id TEXT,
  share_poster_key TEXT,
  shared_at TEXT
);
CREATE INDEX idx_generations_user ON generations(user_id, created_at);
CREATE INDEX idx_generations_status ON generations(status, updated_at);
CREATE INDEX idx_generations_completed ON generations(completed_at);
CREATE INDEX idx_generations_upload ON generations(upload_id);
CREATE INDEX idx_generations_created ON generations(created_at);
CREATE UNIQUE INDEX idx_generations_share ON generations(share_id) WHERE share_id IS NOT NULL;
