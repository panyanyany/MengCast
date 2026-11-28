-- 只对退款快照竞争重计划；其它约束失败必须原样上抛。
CREATE TABLE refund_guard (
  ok INTEGER NOT NULL CONSTRAINT refund_snapshot_guard CHECK (ok = 1)
);
