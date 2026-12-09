-- 「可用」改用 session presence（最長 4 小時、需定期續期），記錄下次續期時間
ALTER TABLE schedules ADD COLUMN renew_at INTEGER NOT NULL DEFAULT 0;
