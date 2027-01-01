-- 秒传 hash 索引 (001 io_file hashSimple/hashMd5 语义, 按用户隔离)
CREATE TABLE IF NOT EXISTS file_hash (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  hash_md5 TEXT NOT NULL,
  hash_simple TEXT DEFAULT '',
  path TEXT DEFAULT '',
  size INTEGER DEFAULT 0,
  update_time INTEGER DEFAULT 0,
  UNIQUE (user_id, hash_md5)
);
CREATE INDEX IF NOT EXISTS idx_file_hash_md5 ON file_hash(user_id, hash_md5);
