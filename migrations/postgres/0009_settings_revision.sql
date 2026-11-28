-- 设置版本与保存审计同事务推进；单行状态用于隔离旧缓存回填。
CREATE TABLE settings_state (
  id INTEGER PRIMARY KEY CONSTRAINT settings_state_singleton CHECK (id = 1),
  revision TEXT NOT NULL CONSTRAINT settings_state_revision_nonempty CHECK (length(revision) > 0)
);

INSERT INTO settings_state(id, revision) VALUES (1, 'initial');
