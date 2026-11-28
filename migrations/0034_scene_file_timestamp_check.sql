-- D1拒绝过长GLOB模式；仅替换日期格式检查，保留历史责任和全部原约束。
CREATE TABLE generation_scene_files_timestamp_v2 (
  generation_id TEXT PRIMARY KEY,
  file_plan_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  scene_plan_id TEXT NOT NULL,
  scene_request_id TEXT NOT NULL,
  auth_identity TEXT NOT NULL,
  files_key TEXT NOT NULL,
  file_name TEXT,
  media_type TEXT,
  byte_length INTEGER,
  sha256 TEXT,
  raw_body TEXT,
  phase TEXT NOT NULL DEFAULT 'prepared',
  claim_token TEXT,
  file_id TEXT,
  remote_expires_at TEXT,
  ready_checked_at TEXT,
  video_plan_id TEXT UNIQUE,
  retired_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CONSTRAINT scene_file_identity_check CHECK (generation_id IS NOT NULL AND length(generation_id)>0
    AND length(file_plan_id)>0 AND length(user_id)>0 AND length(scene_plan_id)>0
    AND length(scene_request_id)>0 AND length(auth_identity)>0 AND length(files_key)>0),
  CONSTRAINT scene_file_phase_check CHECK (phase IN ('prepared','registering','unknown','registered','ready','invalid')),
  CONSTRAINT scene_file_token_check CHECK ((phase='prepared' AND claim_token IS NULL) OR
    (phase<>'prepared' AND claim_token IS NOT NULL AND length(claim_token)>0)),
  CONSTRAINT scene_file_metadata_check CHECK (retired_at IS NOT NULL OR
    (file_name IS NOT NULL AND length(file_name)>0 AND media_type IS NOT NULL
      AND media_type IN ('image/png','image/jpeg','image/webp') AND byte_length IS NOT NULL
      AND byte_length>0 AND byte_length<=67108864 AND byte_length=CAST(byte_length AS INTEGER)
      AND sha256 IS NOT NULL AND length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*' AND raw_body IS NOT NULL AND length(raw_body)>0)),
  CONSTRAINT scene_file_receipt_check CHECK (
    (phase IN ('prepared','registering','unknown') AND file_id IS NULL AND remote_expires_at IS NULL AND ready_checked_at IS NULL) OR
    (phase IN ('registered','ready') AND file_id IS NOT NULL AND length(file_id)>0) OR
    (phase='invalid' AND ((file_id IS NULL AND remote_expires_at IS NULL AND ready_checked_at IS NULL)
      OR (file_id IS NOT NULL AND length(file_id)>0)))),
  CONSTRAINT scene_file_expiry_check CHECK (remote_expires_at IS NULL OR
    (remote_expires_at GLOB '????-??-??T??:??:??.???Z'
      AND (substr(remote_expires_at,1,4) || substr(remote_expires_at,6,2) || substr(remote_expires_at,9,2) || substr(remote_expires_at,12,2) || substr(remote_expires_at,15,2) || substr(remote_expires_at,18,2) || substr(remote_expires_at,21,3)) NOT GLOB '*[^0-9]*')),
  CONSTRAINT scene_file_ready_check CHECK (retired_at IS NOT NULL OR
    (phase='ready' AND remote_expires_at IS NOT NULL AND ready_checked_at IS NOT NULL
      AND (ready_checked_at GLOB '????-??-??T??:??:??.???Z'
      AND (substr(ready_checked_at,1,4) || substr(ready_checked_at,6,2) || substr(ready_checked_at,9,2) || substr(ready_checked_at,12,2) || substr(ready_checked_at,15,2) || substr(ready_checked_at,18,2) || substr(ready_checked_at,21,3)) NOT GLOB '*[^0-9]*') AND remote_expires_at>ready_checked_at) OR
    (phase<>'ready' AND (ready_checked_at IS NULL OR phase='invalid'))),
  CONSTRAINT scene_file_video_link_check CHECK (video_plan_id IS NULL OR
    (length(video_plan_id)>0 AND phase IN ('ready','invalid') AND file_id IS NOT NULL
      AND (retired_at IS NOT NULL OR ready_checked_at IS NOT NULL))),
  CONSTRAINT scene_file_retired_check CHECK (retired_at IS NULL OR
    (file_name IS NULL AND media_type IS NULL AND byte_length IS NULL AND sha256 IS NULL
      AND raw_body IS NULL AND ready_checked_at IS NULL))
);

-- 无外键指向本表；同一迁移事务中复制所有列，不清理或重解释持久事实。
INSERT INTO generation_scene_files_timestamp_v2 SELECT * FROM generation_scene_files;
DROP TABLE generation_scene_files;
ALTER TABLE generation_scene_files_timestamp_v2 RENAME TO generation_scene_files;
