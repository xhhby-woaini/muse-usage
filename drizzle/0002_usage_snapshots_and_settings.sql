CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at INTEGER NOT NULL,
  plan_label TEXT NOT NULL,
  is_free INTEGER NOT NULL,
  weekly_used_pct REAL NOT NULL,
  reset_at TEXT,
  extra_used_pct REAL,
  extra_remaining_tokens INTEGER,
  disk_total_bytes INTEGER NOT NULL,
  disk_used_bytes INTEGER NOT NULL,
  disk_avail_bytes INTEGER NOT NULL,
  workspace_bytes INTEGER NOT NULL,
  cat_spaces_bytes INTEGER NOT NULL,
  cat_media_bytes INTEGER NOT NULL,
  cat_user_files_bytes INTEGER NOT NULL,
  cat_other_bytes INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
DROP TABLE entries;
