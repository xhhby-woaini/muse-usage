CREATE TABLE cloud_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at INTEGER NOT NULL,
  disk_total_bytes INTEGER NOT NULL,
  disk_used_bytes INTEGER NOT NULL,
  disk_avail_bytes INTEGER NOT NULL,
  workspace_bytes INTEGER NOT NULL,
  cat_spaces_bytes INTEGER NOT NULL,
  cat_media_bytes INTEGER NOT NULL,
  cat_user_files_bytes INTEGER NOT NULL,
  cat_other_bytes INTEGER NOT NULL
);
