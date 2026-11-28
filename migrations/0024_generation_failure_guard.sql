-- D1 失败退款在同批内复核任务及分配身份；PG 使用事务行锁，无需此表。
CREATE TABLE generation_failure_guard (
  ok INTEGER NOT NULL CONSTRAINT generation_failure_snapshot_guard CHECK(ok = 1)
);
