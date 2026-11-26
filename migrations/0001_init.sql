CREATE TABLE users (
  id            TEXT PRIMARY KEY NOT NULL,
  username      TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user'    CHECK (role IN ('admin','user')),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','disabled')),
  quota_bytes   INTEGER,              -- NULL = settings.default_quota_bytes; 0 = unlimited
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY NOT NULL,   -- blake3 hex of the cookie token
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE folders (
  id         TEXT PRIMARY KEY NOT NULL,
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id  TEXT REFERENCES folders(id) ON DELETE CASCADE,   -- NULL = owner's root
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX folders_unique_name ON folders(owner_id, COALESCE(parent_id, ''), name);
CREATE INDEX folders_parent ON folders(parent_id);

CREATE TABLE storage_backends (
  id         TEXT PRIMARY KEY NOT NULL,          -- 'local' (built-in) or util::new_id()
  kind       TEXT NOT NULL,                      -- kind id: 'local' | 'r2' | 's3' | …
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  config     TEXT NOT NULL DEFAULT '{}',         -- JSON object, kind-specific, secrets included
  enabled    INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX storage_backends_default ON storage_backends(is_default) WHERE is_default = 1;

CREATE TABLE files (
  id             TEXT PRIMARY KEY NOT NULL,
  owner_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  folder_id      TEXT REFERENCES folders(id) ON DELETE CASCADE,  -- NULL = owner's root
  name           TEXT NOT NULL,
  size           INTEGER NOT NULL,
  mime           TEXT NOT NULL,
  backend        TEXT NOT NULL REFERENCES storage_backends(id),
  chunk_size     INTEGER NOT NULL,
  root_hash      TEXT NOT NULL,        -- see §6
  sha256         TEXT,                 -- whole-file SHA-256, set by the verification pass
  status         TEXT NOT NULL DEFAULT 'verifying' CHECK (status IN ('verifying','verified','corrupt')),
  created_at     INTEGER NOT NULL,
  verified_at    INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX files_unique_name ON files(owner_id, COALESCE(folder_id, ''), name);
CREATE INDEX files_folder ON files(folder_id);
CREATE INDEX files_status ON files(status);

CREATE TABLE uploads (
  id                TEXT PRIMARY KEY NOT NULL,   -- becomes files.id
  owner_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  folder_id         TEXT REFERENCES folders(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  size              INTEGER NOT NULL,
  mime              TEXT NOT NULL,
  backend           TEXT NOT NULL REFERENCES storage_backends(id),
  backend_upload_id TEXT,                         -- Storage::begin_upload session (e.g. S3 multipart id)
  chunk_size        INTEGER NOT NULL,
  chunk_count       INTEGER NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX uploads_owner ON uploads(owner_id);

CREATE TABLE upload_chunks (
  upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  idx       INTEGER NOT NULL,
  hash      TEXT NOT NULL,             -- blake3 hex of the chunk
  part_id   TEXT,                      -- Storage::put_chunk result (R2 part ETag)
  PRIMARY KEY (upload_id, idx)
) WITHOUT ROWID;

CREATE TABLE shares (
  id             TEXT PRIMARY KEY NOT NULL,
  token          TEXT NOT NULL UNIQUE,
  owner_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_id        TEXT REFERENCES files(id) ON DELETE CASCADE,
  folder_id      TEXT REFERENCES folders(id) ON DELETE CASCADE,
  password_hash  TEXT,
  expires_at     INTEGER,
  max_downloads  INTEGER,
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  CHECK ((file_id IS NULL) <> (folder_id IS NULL))
);
CREATE INDEX shares_owner ON shares(owner_id);
