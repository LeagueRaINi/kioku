-- Child-key indexes for the ON DELETE actions from files/folders: without them every deleted
-- file or folder scans the whole child table (ShareX creates one share per upload).
CREATE INDEX shares_file ON shares(file_id);
CREATE INDEX shares_folder ON shares(folder_id);
CREATE INDEX uploads_folder ON uploads(folder_id);
CREATE INDEX api_tokens_folder ON api_tokens(folder_id);
