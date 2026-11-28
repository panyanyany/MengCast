-- 与SQLite同为32位非负美分整数；仅video保存冻结值，不修改旧phase/continuation约束。
ALTER TABLE generation_submissions ADD COLUMN scene_cost_cents INTEGER
  CONSTRAINT generation_submission_scene_cost_check CHECK (scene_cost_cents IS NULL OR
    (stage='video' AND scene_cost_cents>=0 AND scene_cost_cents<=2147483647));
