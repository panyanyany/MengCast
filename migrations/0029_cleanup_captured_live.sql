-- NULL保留旧目标来源未知；新捕获须显式写入，不根据当前来源猜历史分类。
ALTER TABLE media_cleanup_targets ADD COLUMN captured_live INTEGER DEFAULT NULL
  CONSTRAINT media_cleanup_captured_live_check CHECK (captured_live IN (0, 1));
