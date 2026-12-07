CREATE TABLE users (
  oid           TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  refresh_token TEXT NOT NULL,           -- AES-GCM 加密
  needs_login   INTEGER NOT NULL DEFAULT 0,
  access_token  TEXT,                    -- AES-GCM 加密的快取
  access_expires INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  id_hash    TEXT PRIMARY KEY,           -- cookie 內容的 SHA-256
  oid        TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE schedules (
  id           TEXT PRIMARY KEY,
  oid          TEXT NOT NULL,
  days         TEXT NOT NULL,            -- JSON 陣列，0=週日
  start_time   TEXT NOT NULL,            -- HH:MM
  end_time     TEXT NOT NULL,
  availability TEXT NOT NULL,
  tz           TEXT NOT NULL,            -- IANA 時區
  applied_date TEXT,                     -- 只在成功送出後寫入
  claimed_at   INTEGER NOT NULL DEFAULT 0, -- 執行中的租約
  fail_date    TEXT,
  fail_count   INTEGER NOT NULL DEFAULT 0,
  retry_at     INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX schedules_oid ON schedules (oid);
