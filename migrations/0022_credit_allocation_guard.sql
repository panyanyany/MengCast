-- 重建时复制合法残留行，不依赖断言表应为空的运行约定。
CREATE TABLE credit_guard_next (
  ok INTEGER NOT NULL CONSTRAINT credit_allocation_guard CHECK (ok = 1)
);
INSERT INTO credit_guard_next (ok) SELECT ok FROM credit_guard;
DROP TABLE credit_guard;
ALTER TABLE credit_guard_next RENAME TO credit_guard;
