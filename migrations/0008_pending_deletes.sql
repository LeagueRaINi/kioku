-- Stored objects whose rows are gone. Written in the transaction that deletes the rows and removed
-- once the object is deleted from its backend, so a crash or a failing backend cannot leak it.
CREATE TABLE pending_deletes (
  id        TEXT PRIMARY KEY NOT NULL,    -- object id (former files.id / uploads.id)
  backend   TEXT NOT NULL,                -- storage_backends.id (no FK: dropped with the backend by the admin API)
  is_upload INTEGER NOT NULL DEFAULT 0,   -- unfinished upload: abort its session, then delete the object
  session   TEXT,                         -- former uploads.backend_upload_id
  retry_at  INTEGER NOT NULL DEFAULT 0    -- unix seconds; earliest next attempt
) WITHOUT ROWID;
