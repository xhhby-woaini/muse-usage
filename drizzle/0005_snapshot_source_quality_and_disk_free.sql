ALTER TABLE snapshots ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE snapshots ADD COLUMN quality TEXT NOT NULL DEFAULT 'ok';
--> statement-breakpoint
ALTER TABLE cloud_snapshots ADD COLUMN disk_free_bytes INTEGER;
