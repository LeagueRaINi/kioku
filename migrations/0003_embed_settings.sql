CREATE TABLE embed_settings (
  user_id     TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  site_name   TEXT NOT NULL,     -- templates; empty string = omit that part
  author      TEXT NOT NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL,
  color       TEXT NOT NULL,     -- "#RRGGBB"
  image_only  INTEGER NOT NULL DEFAULT 0,   -- image shares: show the picture alone, without the text card
  updated_at  INTEGER NOT NULL
);
