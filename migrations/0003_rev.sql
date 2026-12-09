-- 每次編輯加 1：執行中的 cron 用它確認讀到的排程沒有被改過
ALTER TABLE schedules ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
