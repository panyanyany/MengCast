-- 仅video阶段冻结实际scene成本或既有持久估算；NULL保留历史未知，不填伪造0。
ALTER TABLE generation_submissions ADD COLUMN scene_cost_cents INTEGER
  CONSTRAINT generation_submission_scene_cost_check CHECK (scene_cost_cents IS NULL OR
    (stage='video' AND typeof(scene_cost_cents)='integer' AND scene_cost_cents>=0 AND scene_cost_cents<=2147483647));
