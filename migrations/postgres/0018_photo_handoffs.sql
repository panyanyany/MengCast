-- 照片内容保存在对象存储，数据库仅记录上传/消费竞争及清理责任。
CREATE TABLE photo_handoffs (id TEXT PRIMARY KEY, state TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE INDEX photo_handoffs_expiry ON photo_handoffs(expires_at);
