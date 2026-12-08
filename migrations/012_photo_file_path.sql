-- 012_photo_file_path.sql
-- Photos can now be stored as files under IMG_DIR instead of in the database:
-- file_path is the path relative to IMG_DIR, and file_data is then NULL.
-- Photos stored before this keep their file_data and are served from it.

ALTER TABLE status_record_photos ADD COLUMN IF NOT EXISTS file_path TEXT;
ALTER TABLE status_record_photos ALTER COLUMN file_data DROP NOT NULL;
