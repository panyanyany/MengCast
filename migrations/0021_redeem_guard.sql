-- 兑换资格和奖励配置必须同批复核，仅本约束允许重新规划。
CREATE TABLE redeem_guard (
  ok INTEGER NOT NULL CONSTRAINT redeem_snapshot_guard CHECK (ok = 1)
);
