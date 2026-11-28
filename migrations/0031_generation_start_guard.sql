-- D1 在同批内证明执行认领与任务启动全或无；PG 使用原生事务，不需要此表。
CREATE TABLE generation_start_guard (
  ok INTEGER NOT NULL CONSTRAINT generation_start_snapshot_guard CHECK(ok = 1)
);
