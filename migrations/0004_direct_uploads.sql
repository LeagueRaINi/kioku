ALTER TABLE uploads ADD COLUMN sha256 TEXT;            -- whole-file SHA-256 claimed by the uploader (hex), set at completion
ALTER TABLE upload_chunks ADD COLUMN sha256 TEXT;      -- part SHA-256 (hex), recorded at presign (direct) or computed (relay)
ALTER TABLE files ADD COLUMN verify_method TEXT CHECK (verify_method IN ('read_back','bucket_checksum'));
UPDATE files SET verify_method = 'read_back' WHERE status = 'verified';
