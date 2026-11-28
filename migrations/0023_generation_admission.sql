-- 生成准入各有独立身份，不修改原积分分配断言及其残留数据。
CREATE TABLE generation_daily_guard (
  ok INTEGER NOT NULL CONSTRAINT generation_daily_cap_guard CHECK (ok = 1)
);
CREATE TABLE generation_active_guard (
  ok INTEGER NOT NULL CONSTRAINT generation_active_cap_guard CHECK (ok = 1)
);
CREATE TABLE generation_account_guard (
  ok INTEGER NOT NULL CONSTRAINT generation_account_active_guard CHECK (ok = 1)
);
CREATE TABLE generation_upload_guard (
  ok INTEGER NOT NULL CONSTRAINT generation_upload_eligible_guard CHECK (ok = 1)
);
