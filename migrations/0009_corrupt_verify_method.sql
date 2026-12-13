-- A corrupt file is vouched for by nothing: without a method, a restart during its re-verification
-- re-queues the read-back instead of returning it to 'verified'.
UPDATE files SET verify_method = NULL WHERE status = 'corrupt';
