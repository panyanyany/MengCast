-- 冻结实际请求，不对业务源级联；退休清敏感输入但保留最小远端责任墓碑。
CREATE TABLE generation_submissions (
  generation_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  plan_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  endpoint TEXT,
  raw_body TEXT,
  auth_identity TEXT NOT NULL,
  idempotency_key TEXT,
  continuation_body TEXT,
  phase TEXT NOT NULL DEFAULT 'prepared',
  claim_token TEXT,
  request_id TEXT,
  result_meta TEXT,
  accepted_at TEXT,
  retired_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (generation_id, stage),
  CONSTRAINT generation_submission_stage_check CHECK (stage IN ('single','scene','video')),
  CONSTRAINT generation_submission_provider_check CHECK (provider IN ('fal','yir','nanoapi','mock')),
  CONSTRAINT generation_submission_version_check CHECK (schema_version=1),
  CONSTRAINT generation_submission_identity_check CHECK (length(generation_id)>0 AND length(plan_id)>0 AND length(user_id)>0 AND length(auth_identity)>0),
  CONSTRAINT generation_submission_provider_stage_check CHECK (stage NOT IN ('scene','video') OR provider='yir'),
  CONSTRAINT generation_submission_body_check CHECK (retired_at IS NOT NULL OR (endpoint IS NOT NULL AND length(endpoint)>0 AND raw_body IS NOT NULL)),
  CONSTRAINT generation_submission_phase_check CHECK (phase IN ('prepared','inflight','accepted','unknown')),
  CONSTRAINT generation_submission_token_check CHECK ((claim_token IS NULL OR length(claim_token)>0) AND
    ((phase='prepared' AND claim_token IS NULL) OR
     (phase IN ('inflight','unknown','accepted') AND claim_token IS NOT NULL) OR
     phase NOT IN ('prepared','inflight','unknown','accepted'))),
  CONSTRAINT generation_submission_receipt_check CHECK (
    phase NOT IN ('prepared','inflight','unknown','accepted') OR
    (phase IN ('prepared','inflight','unknown') AND request_id IS NULL AND result_meta IS NULL AND accepted_at IS NULL) OR
    (phase='accepted' AND request_id IS NOT NULL AND length(request_id)>0 AND accepted_at IS NOT NULL AND
      (result_meta IS NOT NULL OR retired_at IS NOT NULL))),
  CONSTRAINT generation_submission_continuation_check CHECK (retired_at IS NOT NULL OR
    (stage='scene' AND continuation_body IS NOT NULL) OR (stage<>'scene' AND continuation_body IS NULL)),
  CONSTRAINT generation_submission_idempotency_check CHECK (
    (provider='yir' AND idempotency_key IS NOT NULL AND length(idempotency_key)>0) OR
    (provider<>'yir' AND idempotency_key IS NULL)),
  CONSTRAINT generation_submission_retired_check CHECK (retired_at IS NULL OR
    (endpoint IS NULL AND raw_body IS NULL AND continuation_body IS NULL AND result_meta IS NULL))
);
CREATE UNIQUE INDEX generation_submission_initial_unique ON generation_submissions(generation_id) WHERE stage IN ('single','scene');
