-- 本次领取身份由业务随机生成；旧行保持NULL，不能默认伪装为已领取。
ALTER TABLE email_outbox ADD COLUMN delivery_claim TEXT;
