CREATE TABLE api_tokens (
  id                TEXT PRIMARY KEY NOT NULL,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,          -- blake3 hex of the secret
  folder_id         TEXT REFERENCES folders(id) ON DELETE SET NULL,   -- NULL = folder "ShareX" in the user's root
  link_kind         TEXT NOT NULL DEFAULT 'raw' CHECK (link_kind IN ('raw','page')),
  share_expiry_days INTEGER,                        -- NULL = links never expire (subject to settings.max_share_days)
  created_at        INTEGER NOT NULL,
  last_used_at      INTEGER
);
CREATE INDEX api_tokens_user ON api_tokens(user_id);

ALTER TABLE shares ADD COLUMN delete_token_hash TEXT;   -- blake3 hex; set for links created by API uploads
CREATE UNIQUE INDEX shares_delete_token ON shares(delete_token_hash) WHERE delete_token_hash IS NOT NULL;
