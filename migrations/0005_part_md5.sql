-- Per-part integrity switches from SHA-256 to MD5 (R2 rejects SHA-256 part checksums; part ETag = MD5).
ALTER TABLE upload_chunks RENAME COLUMN sha256 TO md5;   -- part MD5 (hex) for object-store uploads
