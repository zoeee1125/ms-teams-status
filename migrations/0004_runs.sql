-- 執行紀錄：每條排程當天第一次套用，以及所有失敗（每 2 分鐘的續送成功不記）
CREATE TABLE runs (
  id           INTEGER PRIMARY KEY,
  oid          TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  availability TEXT NOT NULL,
  span         TEXT NOT NULL,            -- 排程時段 HH:MM–HH:MM
  ok           INTEGER NOT NULL,
  error        TEXT
);
CREATE INDEX runs_oid_ts ON runs (oid, ts);

-- 排程器心跳：cron 每次執行都更新 last_cron
CREATE TABLE meta (
  name  TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
