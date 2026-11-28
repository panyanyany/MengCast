-- 邀请并发领取或追回有独立约束身份，不能将其它账务 CHECK 当成可选奖励冲突。
CREATE TABLE referral_guard (
  ok INTEGER NOT NULL CONSTRAINT referral_claim_guard CHECK (ok = 1)
);
