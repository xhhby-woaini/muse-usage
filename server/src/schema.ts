import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per sync: the official weekly-usage reading plus the cloud-disk
// measurement taken at the same moment. Daily/hourly consumption is derived
// from differences between consecutive rows, never estimated.
export const snapshots = sqliteTable("snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  takenAt: integer("taken_at", { mode: "timestamp_ms" }).notNull(),
  planLabel: text("plan_label").notNull(),
  isFree: integer("is_free", { mode: "boolean" }).notNull(),
  weeklyUsedPct: real("weekly_used_pct").notNull(),
  resetAt: text("reset_at"),
  extraUsedPct: real("extra_used_pct"),
  extraRemainingTokens: integer("extra_remaining_tokens"),
  diskTotalBytes: integer("disk_total_bytes").notNull(),
  diskUsedBytes: integer("disk_used_bytes").notNull(),
  diskAvailBytes: integer("disk_avail_bytes").notNull(),
  workspaceBytes: integer("workspace_bytes").notNull(),
  catSpacesBytes: integer("cat_spaces_bytes").notNull(),
  catMediaBytes: integer("cat_media_bytes").notNull(),
  catUserFilesBytes: integer("cat_user_files_bytes").notNull(),
  catOtherBytes: integer("cat_other_bytes").notNull(),
  // Trigger source (manual/auto/schedule/unknown) and quality flag
  // (ok/correction/assumed-reset). Rows before V2.0 default to unknown/ok.
  source: text("source").notNull().default("unknown"),
  quality: text("quality").notNull().default("ok"),
});

// Cloud-disk measurements. The privileged sandbox cannot see the real
// workspace, so the user's agent measures it on the host and saves rows here
// through the saveCloudSnapshot action.
export const cloudSnapshots = sqliteTable("cloud_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  takenAt: integer("taken_at", { mode: "timestamp_ms" }).notNull(),
  diskTotalBytes: integer("disk_total_bytes").notNull(),
  diskUsedBytes: integer("disk_used_bytes").notNull(),
  diskAvailBytes: integer("disk_avail_bytes").notNull(),
  // Total free incl. reserved blocks (bfree); avail is bavail. Their
  // difference is the filesystem reserve. Null on pre-V2.0 rows.
  diskFreeBytes: integer("disk_free_bytes"),
  workspaceBytes: integer("workspace_bytes").notNull(),
  catSpacesBytes: integer("cat_spaces_bytes").notNull(),
  catMediaBytes: integer("cat_media_bytes").notNull(),
  catUserFilesBytes: integer("cat_user_files_bytes").notNull(),
  catOtherBytes: integer("cat_other_bytes").notNull(),
});

// Largest files in the workspace, replaced wholesale on each scan by the
// user's agent (see saveLargeFiles). Excludes node_modules/.git so the list
// shows content the user can actually clean up.
export const largeFiles = sqliteTable("large_files", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  takenAt: integer("taken_at", { mode: "timestamp_ms" }).notNull(),
  path: text("path").notNull(),
  bytes: integer("bytes").notNull(),
});

// Small key/value store for the glass appearance settings.
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
