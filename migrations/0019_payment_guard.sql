-- 付款规划与首付激活必须在同批证明身份和非终态，防止零积分退款后重新入账。
CREATE TABLE payment_guard (
  ok INTEGER NOT NULL CONSTRAINT payment_snapshot_guard CHECK (ok = 1)
);
