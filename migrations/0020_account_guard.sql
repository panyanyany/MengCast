-- 注册身份及注销记录必须在同批重验，避免陈旧预读重复赠送或改绑。
CREATE TABLE account_guard (
  ok INTEGER NOT NULL CONSTRAINT account_snapshot_guard CHECK (ok = 1)
);
