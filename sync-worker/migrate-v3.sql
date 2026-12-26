-- Existing databases only. A duplicate column deliberately fails a second run.
ALTER TABLE history ADD COLUMN sender TEXT;
CREATE INDEX history_bucket ON history(vault, substr(identity,1,2), identity);
CREATE TABLE relay_manifest (
  vault TEXT PRIMARY KEY,
  tip INTEGER NOT NULL,
  hashes TEXT NOT NULL
);
