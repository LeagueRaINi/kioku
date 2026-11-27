-- The "without the text card" embed option now covers videos as well as images.
ALTER TABLE embed_settings RENAME COLUMN image_only TO media_only;
