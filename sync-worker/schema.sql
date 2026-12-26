CREATE TABLE IF NOT EXISTS epoch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO epoch VALUES (1, lower(hex(randomblob(16))));

CREATE TABLE IF NOT EXISTS history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  vault TEXT NOT NULL,
  identity TEXT NOT NULL,
  record TEXT NOT NULL,
  UNIQUE (vault, identity)
);
CREATE INDEX IF NOT EXISTS history_pull ON history(vault, seq);
