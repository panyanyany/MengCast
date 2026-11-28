-- 流水与批次仍由统一账务入口同事务维护，不以触发器替代业务锁与幂等规则。
CREATE TABLE credit_ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ledger_user ON credit_ledger(user_id, created_at);
CREATE INDEX idx_ledger_ref ON credit_ledger(ref_id);

CREATE TABLE credit_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  ref_id TEXT,
  amount INTEGER NOT NULL CHECK (amount > 0),
  remaining INTEGER NOT NULL CONSTRAINT credit_grants_remaining_check CHECK (remaining >= 0 AND remaining <= amount),
  expires_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_grants_user ON credit_grants(user_id, expires_at);
CREATE INDEX idx_grants_expiring ON credit_grants(expires_at) WHERE remaining > 0 AND expires_at IS NOT NULL;

-- 分配可先于流水写入，保留原设计仅引用批次；事务入口负责全量分配与账户归属。
CREATE TABLE credit_allocations (
  ledger_key TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES credit_grants(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  PRIMARY KEY (ledger_key, grant_id)
);
CREATE INDEX idx_allocations_grant ON credit_allocations(grant_id);

-- 保留共用领域断言的数据形状；PG 的账户锁和事务规则由适配实现。
CREATE TABLE credit_guard (ok INTEGER NOT NULL CONSTRAINT credit_allocation_guard CHECK (ok = 1));
CREATE TABLE referral_guard (ok INTEGER NOT NULL CONSTRAINT referral_claim_guard CHECK (ok = 1));

CREATE TABLE redeem_codes (
  code TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits > 0),
  max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CONSTRAINT redeem_codes_used_count_check CHECK (used_count >= 0 AND used_count <= max_uses),
  credit_valid_days INTEGER CHECK (credit_valid_days IS NULL OR credit_valid_days >= 1),
  expires_at TEXT,
  note TEXT NOT NULL,
  disabled_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_redeem_codes_batch ON redeem_codes(batch_id, created_at);

CREATE TABLE redeem_uses (
  code TEXT NOT NULL REFERENCES redeem_codes(code),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (code, user_id)
);
CREATE INDEX idx_redeem_uses_user ON redeem_uses(user_id);

CREATE TABLE referrals (
  invitee_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  inviter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reject_reason TEXT,
  reward_order_id TEXT UNIQUE,
  reward_credits INTEGER,
  rewarded_at TEXT,
  reversed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_referrals_inviter ON referrals(inviter_id, created_at);
CREATE INDEX idx_referrals_inviter_ip ON referrals(inviter_id, ip_hash);
