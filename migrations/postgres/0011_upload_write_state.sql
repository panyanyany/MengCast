-- 既有上传及可信种子默认ready；新写入可预约pending，资格激活由后续业务负责。
ALTER TABLE uploads ADD COLUMN write_state TEXT NOT NULL DEFAULT 'ready'
  CONSTRAINT uploads_write_state_check CHECK (write_state IN ('pending', 'ready'));
