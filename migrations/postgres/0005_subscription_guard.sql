-- 订阅预读快照必须同批重验；仅此约束允许业务有界重计划。
CREATE TABLE subscription_guard (
  ok INTEGER NOT NULL CONSTRAINT subscription_snapshot_guard CHECK (ok = 1)
);
