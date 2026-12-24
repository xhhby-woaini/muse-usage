// Usage & billing panel actions.
//
// Data comes from the host-side `measureUsage` privileged function, which
// reads the official Muse usage brief. Every accepted reading stores one
// snapshot (identical readings inside the heartbeat window are dropped, so
// concurrent refreshes are idempotent); daily/hourly/trend figures are
// derived by the pure engine in stats.ts from snapshot differences and are
// labelled as observed estimates in the UI. The official source only
// publishes the weekly percentage, reset instant and extra-token balance,
// so nothing here is estimated by category or converted to tokens.
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import { contracts } from "@space/privileged";
import * as schema from "./schema";
import {
  alertDecision,
  classifyInterval,
  computeStats,
  shanghaiHour,
  shouldInsertSnapshot,
  type Snap,
} from "./stats";

const snapshotShape = z.object({
  takenAt: z.string(),
  planLabel: z.string(),
  isFree: z.boolean(),
  weeklyUsedPct: z.number(),
  resetAt: z.string().nullable(),
  extraUsedPct: z.number().nullable(),
  extraRemainingTokens: z.number().nullable(),
});

const cloudShape = z.object({
  takenAt: z.string(),
  diskTotalBytes: z.number(),
  diskUsedBytes: z.number(),
  diskAvailBytes: z.number(),
  diskFreeBytes: z.number().nullable(),
  workspaceBytes: z.number(),
  catSpacesBytes: z.number(),
  catMediaBytes: z.number(),
  catUserFilesBytes: z.number(),
  catOtherBytes: z.number(),
});

const settingsShape = z.object({
  opacity: z.number(),
  blur: z.number(),
  sound: z.boolean(),
  alertThreshold: z.number(),
  resetAlert: z.boolean(),
  anomalyAlert: z.boolean(),
  quietStart: z.number().nullable(),
  quietEnd: z.number().nullable(),
});

const dayShape = z.object({
  dateKey: z.string(),
  value: z.number(),
  hourUnallocated: z.number(),
  recorded: z.boolean(),
  complete: z.boolean(),
  isToday: z.boolean(),
  crossDayGap: z.boolean(),
  partialStart: z.boolean(),
  firstSnapAt: z.string().nullable(),
});

const intervalShape = z.object({
  from: z.string(),
  to: z.string(),
  fromUsed: z.number(),
  toUsed: z.number(),
  delta: z.number(),
  kind: z.string(),
});

const largeFilesShape = z.object({
  takenAt: z.string(),
  files: z.array(z.object({ path: z.string(), bytes: z.number() })),
});

type SnapshotRow = typeof schema.snapshots.$inferSelect;
type CloudRow = typeof schema.cloudSnapshots.$inferSelect;
type Settings = z.infer<typeof settingsShape>;

/**
 * Private statistics, exact balances and file paths are owner-only.
 * An identified non-owner (shared-copy guest, peer connection) is always
 * refused. An absent viewer is the local trusted context — the owner's
 * own page, schedule and agent run without a viewer identity in this
 * runtime (verified: audit capture and action invocation carry none, so
 * requiring one would lock the owner out and stop the hourly sync).
 * Agent-task save callbacks additionally require a single-use token
 * minted when the task spawns (see assertOwnerOrToken).
 */
function isOwner(ctx: Ctx): boolean {
  return !ctx.viewer || ctx.viewer.isOwner;
}

function assertOwner(ctx: Ctx): void {
  if (!isOwner(ctx)) {
    throw new Error("这是私人用量数据，只有本人可以查看。");
  }
}

async function getOrCreateTaskToken(ctx: Ctx, key: string): Promise<string> {
  const raw = await getSetting(ctx, key);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { token: string; expires: number };
      if (parsed.token && parsed.expires > Date.now()) return parsed.token;
    } catch {
      // mint a fresh one below
    }
  }
  const token = crypto.randomUUID();
  await setSetting(
    ctx,
    key,
    JSON.stringify({ token, expires: Date.now() + 30 * 60_000 }),
  );
  return token;
}

async function assertOwnerOrToken(
  ctx: Ctx,
  key: string,
  token: string | undefined,
): Promise<void> {
  if (ctx.viewer?.isOwner) return;
  if (ctx.viewer && !ctx.viewer.isOwner) {
    throw new Error("这是私人用量数据，只有本人可以查看。");
  }
  const raw = await getSetting(ctx, key);
  if (raw && token) {
    try {
      const parsed = JSON.parse(raw) as { token: string; expires: number };
      if (parsed.token === token && parsed.expires > Date.now()) {
        // Single use: burn the token so it cannot be replayed.
        await setSetting(ctx, key, JSON.stringify({ token: "", expires: 0 }));
        return;
      }
    } catch {
      // fall through to refusal
    }
  }
  throw new Error("这是私人用量数据，只有本人可以查看。");
}

function toSnapshot(row: SnapshotRow): z.infer<typeof snapshotShape> {
  return {
    takenAt: row.takenAt.toISOString(),
    planLabel: row.planLabel,
    isFree: row.isFree,
    weeklyUsedPct: row.weeklyUsedPct,
    resetAt: row.resetAt,
    extraUsedPct: row.extraUsedPct,
    extraRemainingTokens: row.extraRemainingTokens,
  };
}

function toCloud(row: CloudRow): z.infer<typeof cloudShape> {
  return {
    takenAt: row.takenAt.toISOString(),
    diskTotalBytes: row.diskTotalBytes,
    diskUsedBytes: row.diskUsedBytes,
    diskAvailBytes: row.diskAvailBytes,
    diskFreeBytes: row.diskFreeBytes,
    workspaceBytes: row.workspaceBytes,
    catSpacesBytes: row.catSpacesBytes,
    catMediaBytes: row.catMediaBytes,
    catUserFilesBytes: row.catUserFilesBytes,
    catOtherBytes: row.catOtherBytes,
  };
}

function rowToSnap(row: SnapshotRow): Snap {
  return {
    takenAt: row.takenAt.getTime(),
    used: row.weeklyUsedPct,
    resetAt: row.resetAt ? Date.parse(row.resetAt) : null,
    extra: row.extraRemainingTokens,
  };
}

async function latestCloud(ctx: Ctx): Promise<CloudRow | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.cloudSnapshots)
    .orderBy(desc(schema.cloudSnapshots.takenAt))
    .limit(1);
  return row ?? null;
}

async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings);
  return rows.find((r) => r.key === key)?.value ?? null;
}

async function setSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

async function loadSettings(ctx: Ctx): Promise<Settings> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const opacity = Number(map.get("opacity"));
  const blur = Number(map.get("blur"));
  const threshold = Number(map.get("alert_threshold"));
  const quietStart = Number(map.get("quiet_start"));
  const quietEnd = Number(map.get("quiet_end"));
  return {
    opacity: Number.isFinite(opacity) && opacity >= 10 && opacity <= 100 ? opacity : 50,
    blur: Number.isFinite(blur) && blur >= 0 && blur <= 60 ? blur : 18,
    // Existing preference is preserved; unset keeps the long-standing default.
    sound: map.get("sound") !== "0",
    alertThreshold: [5, 15, 30].includes(threshold) ? threshold : 15,
    resetAlert: map.get("reset_alert") === "1",
    anomalyAlert: map.get("anomaly_alert") === "1",
    quietStart:
      map.has("quiet_start") && Number.isInteger(quietStart) && quietStart >= 0 && quietStart <= 23
        ? quietStart
        : null,
    quietEnd:
      map.has("quiet_end") && Number.isInteger(quietEnd) && quietEnd >= 0 && quietEnd <= 23
        ? quietEnd
        : null,
  };
}

function inQuietHours(settings: Settings, nowMs: number): boolean {
  if (settings.quietStart == null || settings.quietEnd == null) return false;
  if (settings.quietStart === settings.quietEnd) return false;
  const hour = shanghaiHour(nowMs);
  return settings.quietStart < settings.quietEnd
    ? hour >= settings.quietStart && hour < settings.quietEnd
    : hour >= settings.quietStart || hour < settings.quietEnd;
}

/**
 * The privileged sandbox cannot see the real workspace, so cloud-disk
 * measurement runs as a background agent task on the user's host and saves
 * through saveCloudSnapshot. Started only when the last measurement is
 * stale, so it costs a task at most twice a day (hourly on manual sync).
 */
async function maybeMeasureCloud(ctx: Ctx, force: boolean): Promise<boolean> {
  const cloud = await latestCloud(ctx);
  const maxAgeMs = (force ? 1 : 12) * 3600 * 1000;
  if (cloud && Date.now() - cloud.takenAt.getTime() < maxAgeMs) return false;
  const token = await getOrCreateTaskToken(ctx, "cloud_measure_token");
  const result = await ctx.agent.spawnTask(
    [
      "你是「用量与账单」Space 的云空间测量任务。请在用户主机上实测 Muse 云空间占用，并通过 saveCloudSnapshot 动作保存结果，不要编造或估算数字，也不要给用户发聊天消息。",
      "1. 运行 `df -B1 ~`，取数据行第 2/3/4 列作为 diskTotalBytes / diskUsedBytes / diskAvailBytes。",
      "2. 运行 `python3 -c \"import os; s=os.statvfs(os.path.expanduser('~')); print(s.f_bfree*s.f_bsize)\"`，输出作为 diskFreeBytes（含保留块的总空闲）。",
      "3. 运行 `du -sb ~/workspace ~/workspace/ts-spaces ~/workspace/imagine_media ~/workspace/stickers ~/workspace/avatars ~/workspace/user ~/workspace/your_files ~/memory`，目录不存在按 0 计。",
      "4. 计算：catSpacesBytes = ts-spaces；catMediaBytes = imagine_media + stickers + avatars；catUserFilesBytes = user + your_files；workspaceBytes = workspace + memory；catOtherBytes = max(0, workspace - ts-spaces - catMediaBytes - catUserFilesBytes) + memory。",
      `5. 调用 saveCloudSnapshot 保存以上全部字节数（整数），并带上参数 token: "${token}"（一次性校验码）。保存成功后简短回复完成即可。`,
    ].join("\n"),
    { expectsAction: "saveCloudSnapshot", dedupeKey: "cloud-measure" },
  );
  return result.ok;
}

/**
 * Large-file scan, same pattern as the cloud measurement: the privileged
 * sandbox cannot see the real workspace, so the user's agent scans on the
 * host and saves through saveLargeFiles. Stale after 12h (1h on manual
 * sync / explicit rescan), so it costs a task at most twice a day.
 */
async function maybeScanLargeFiles(ctx: Ctx, force: boolean): Promise<boolean> {
  const takenAtRaw = await getSetting(ctx, "large_files_taken_at");
  const takenAt = takenAtRaw ? Number(takenAtRaw) : NaN;
  const maxAgeMs = (force ? 1 : 12) * 3600 * 1000;
  if (Number.isFinite(takenAt) && Date.now() - takenAt < maxAgeMs) return false;
  const token = await getOrCreateTaskToken(ctx, "large_scan_token");
  const result = await ctx.agent.spawnTask(
    [
      "你是「用量与账单」Space 的大文件扫描任务。请在用户主机上实测工作区最大的文件，并通过 saveLargeFiles 动作保存结果，不要编造或估算，也不要给用户发聊天消息。",
      "1. 运行：`find ~/workspace ~/memory -type d \\( -name node_modules -o -name .git \\) -prune -o -type f -printf '%s\\t%p\\n' 2>/dev/null | sort -rn | head -30`",
      "2. 取输出的全部行（最多 30 个）：第一列是字节数（整数），第二列是绝对路径；把路径开头的用户主目录替换成 `~/`（例如 `/home/xxx/workspace/a.mp4` 写成 `~/workspace/a.mp4`）。",
      `3. 调用 saveLargeFiles，files 按大小从大到小排列，每项 {path, bytes}，并带上参数 token: "${token}"（一次性校验码）。保存成功后简短回复完成即可。`,
    ].join("\n"),
    { expectsAction: "saveLargeFiles", dedupeKey: "large-files-scan" },
  );
  return result.ok;
}

interface AlertState {
  cycle: string | null;
  state: "none" | "pending" | "dispatched" | "failed";
  attempts: number;
  updatedAt: number;
}

async function loadAlertState(ctx: Ctx): Promise<AlertState> {
  const raw = await getSetting(ctx, "low_alert_state");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as AlertState;
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // fall through to legacy flag
    }
  }
  // Pre-V2.0 flag: a recorded cycle means the alert was already sent.
  const legacy = await getSetting(ctx, "low_alert_cycle");
  return {
    cycle: legacy,
    state: legacy ? "dispatched" : "none",
    attempts: legacy ? 1 : 0,
    updatedAt: 0,
  };
}

async function saveAlertState(ctx: Ctx, state: AlertState): Promise<void> {
  await setSetting(ctx, "low_alert_state", JSON.stringify(state));
}

/**
 * Low-quota alert: when remaining weekly quota drops below the configured
 * threshold (default 15%; exactly at the threshold does not fire), ask the
 * user's agent to post one reminder in the main chat. State is persisted
 * (pending/dispatched/failed + attempts) so restarts never re-send and a
 * failed dispatch retries at most 3 times. "Dispatched" means the task was
 * accepted; the channel offers no delivery receipt, which the UI states.
 * Runs inside refreshUsage, which the hourly schedule, page open, and
 * manual sync all go through — the agent task only spawns on the crossing.
 */
async function maybeLowQuotaAlert(
  ctx: Ctx,
  reading: {
    weeklyUsedPct: number;
    resetAt: string | null;
    isFree: boolean;
    extraRemainingTokens: number | null;
  },
  settings: Settings,
): Promise<boolean> {
  const remaining = 100 - reading.weeklyUsedPct;
  const cycleKey = reading.resetAt ?? "unknown";
  const alert = await loadAlertState(ctx);
  const decision = alertDecision({
    remaining,
    threshold: settings.alertThreshold,
    cycleKey,
    alertedCycle: alert.cycle,
    state: alert.state,
    attempts: alert.attempts,
    inQuietHours: inQuietHours(settings, Date.now()),
  });
  if (decision === "none") {
    // Deferred by quiet hours: remember pending so it fires afterwards,
    // unless the cycle resets first (cycleKey changes -> fresh decision).
    if (
      remaining < settings.alertThreshold &&
      inQuietHours(settings, Date.now()) &&
      !(alert.cycle === cycleKey && alert.state === "dispatched")
    ) {
      await saveAlertState(ctx, {
        cycle: cycleKey,
        state: "pending",
        attempts: alert.cycle === cycleKey ? alert.attempts : 0,
        updatedAt: Date.now(),
      });
    }
    return false;
  }

  const attempts = (alert.cycle === cycleKey ? alert.attempts : 0) + 1;
  await saveAlertState(ctx, {
    cycle: cycleKey,
    state: "pending",
    attempts,
    updatedAt: Date.now(),
  });
  const resetText = reading.resetAt
    ? new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(reading.resetAt))
    : "时间未公布";
  const extraText =
    reading.extraRemainingTokens != null
      ? `额外 token 还剩 ${(reading.extraRemainingTokens / 1e8).toFixed(1)} 亿，周额度用完后会先扣它。`
      : "";
  const result = await ctx.agent.spawnTask(
    [
      "请在主聊天给用户发一条用量提醒，只发这一条，不要做其他事，也不要调用任何 Space 动作。",
      `提醒内容（可直接发送，数字不要改）：「⚠️ 本周 Muse ${reading.isFree ? "免费" : ""}额度只剩 ${remaining.toFixed(0)}% 了（已用 ${reading.weeklyUsedPct.toFixed(0)}%），${resetText} 重置。${extraText}注意控制用量，别用完才发现。」`,
      `这是用户在「用量与账单」Space 里定的规则：剩余低于 ${settings.alertThreshold}% 提醒一次，本周期不再重复。`,
    ].join("\n"),
    { dedupeKey: `low-quota-alert-${cycleKey}` },
  );
  await saveAlertState(ctx, {
    cycle: cycleKey,
    state: result.ok ? "dispatched" : "failed",
    attempts,
    updatedAt: Date.now(),
  });
  return result.ok;
}

/** Optional reset-confirmed / anomaly reminders (default off). */
async function maybeEventAlerts(
  ctx: Ctx,
  prev: SnapshotRow | null,
  measured: { weeklyUsedPct: number; resetAt: string | null },
  quality: string,
  settings: Settings,
): Promise<void> {
  if (!prev) return;
  const prevReset = prev.resetAt ? Date.parse(prev.resetAt) : null;
  const nextReset = measured.resetAt ? Date.parse(measured.resetAt) : null;
  if (
    settings.resetAlert &&
    prevReset != null &&
    nextReset != null &&
    nextReset > prevReset
  ) {
    const already = await getSetting(ctx, "reset_alert_cycle");
    if (already !== measured.resetAt) {
      const result = await ctx.agent.spawnTask(
        [
          "请在主聊天给用户发一条用量提醒，只发这一条，不要做其他事，也不要调用任何 Space 动作。",
          `提醒内容（可直接发送，数字不要改）：「✅ Muse 周额度已重置，新周期已用 ${measured.weeklyUsedPct.toFixed(0)}%，剩余 ${(100 - measured.weeklyUsedPct).toFixed(0)}%。」`,
          "这是用户在「用量与账单」Space 里开启的重置提醒，每周期一次。",
        ].join("\n"),
        { dedupeKey: `reset-alert-${measured.resetAt}` },
      );
      if (result.ok && measured.resetAt) {
        await setSetting(ctx, "reset_alert_cycle", measured.resetAt);
      }
    }
  }
  if (settings.anomalyAlert && quality === "correction") {
    const drop = prev.weeklyUsedPct - measured.weeklyUsedPct;
    if (drop >= 2) {
      await ctx.agent.spawnTask(
        [
          "请在主聊天给用户发一条用量提醒，只发这一条，不要做其他事，也不要调用任何 Space 动作。",
          `提醒内容（可直接发送，数字不要改）：「ℹ️ Muse 官方周已用从 ${prev.weeklyUsedPct.toFixed(0)}% 回落到 ${measured.weeklyUsedPct.toFixed(0)}%，周期未变，像是官方修正，面板已按有符号修正记账。」`,
          "这是用户在「用量与账单」Space 里开启的异常提醒。",
        ].join("\n"),
        { dedupeKey: `anomaly-alert-${prev.takenAt.getTime()}-${measured.weeklyUsedPct}` },
      );
    }
  }
}

export const Actions = {
  getDashboard: defineAction({
    description:
      "Returns the latest usage snapshot, observed daily/hourly statistics, cycle archive, cloud storage, large files, alert state and settings. Owner only.",
    request: z.object({}),
    response: z.object({
      privateBlocked: z.boolean(),
      latest: snapshotShape.nullable(),
      firstTakenAt: z.string().nullable(),
      stats: z.object({
        days: z.array(dayShape),
        todayHours: z.array(z.number()),
        todayIntervals: z.array(intervalShape),
        crossDayUnallocated: z.number(),
        cumulativeObserved: z.number(),
        correctionTotal: z.number(),
        gapCount: z.number(),
        yesterdayCompare: z.object({
          comparable: z.boolean(),
          todaySoFar: z.number().nullable(),
          yesterdaySamePeriod: z.number().nullable(),
        }),
        extraNetToday: z.number().nullable(),
        extraNet7d: z.number().nullable(),
        cycles: z.array(
          z.object({
            resetAt: z.string().nullable(),
            firstSeenAt: z.string(),
            lastSeenAt: z.string(),
            lastUsed: z.number(),
            lastRemaining: z.number(),
            observedNet: z.number(),
            exhaustedObserved: z.boolean(),
            tailObserved: z.boolean(),
            isCurrent: z.boolean(),
            extraChange: z.number().nullable(),
          }),
        ),
        completeDayAverage: z
          .object({
            average: z.number(),
            sampleDays: z.number(),
            windowDays: z.number(),
          })
          .nullable(),
      }),
      forecast: z.object({
        budgetPerHour: z.number().nullable(),
        hoursLeft: z.number().nullable(),
        resetPending: z.boolean(),
        status: z.enum(["enough", "risk", "insufficient", "pending-reset", "unknown"]),
        sampleDays: z.number(),
        avgDaily: z.number().nullable(),
        projectedNeed: z.number().nullable(),
      }),
      sync: z.object({
        status: z.enum(["normal", "delayed", "failed", "never"]),
        lastOkAt: z.string().nullable(),
        lastError: z.string().nullable(),
        nextPlannedAt: z.string().nullable(),
      }),
      cloud: cloudShape.nullable(),
      largeFiles: largeFilesShape.nullable(),
      lowAlert: z.object({
        threshold: z.number(),
        state: z.enum(["none", "pending", "dispatched", "failed"]),
        alertedThisCycle: z.boolean(),
      }),
      settings: settingsShape,
      serverNow: z.string(),
    }),
    async handler(ctx) {
      const nowMs = Date.now();
      if (!isOwner(ctx)) {
        // No private data leaves without a verified owner identity; the
        // page renders an explicit blocked state instead of erroring.
        return {
          privateBlocked: true,
          latest: null,
          firstTakenAt: null,
          stats: {
            days: [],
            todayHours: new Array<number>(24).fill(0),
            todayIntervals: [],
            crossDayUnallocated: 0,
            cumulativeObserved: 0,
            correctionTotal: 0,
            gapCount: 0,
            yesterdayCompare: {
              comparable: false,
              todaySoFar: null,
              yesterdaySamePeriod: null,
            },
            extraNetToday: null,
            extraNet7d: null,
            cycles: [],
            completeDayAverage: null,
          },
          forecast: {
            budgetPerHour: null,
            hoursLeft: null,
            resetPending: false,
            status: "unknown" as const,
            sampleDays: 0,
            avgDaily: null,
            projectedNeed: null,
          },
          sync: {
            status: "never" as const,
            lastOkAt: null,
            lastError: null,
            nextPlannedAt: null,
          },
          cloud: null,
          largeFiles: null,
          lowAlert: { threshold: 15, state: "none" as const, alertedThisCycle: false },
          settings: {
            opacity: 50,
            blur: 18,
            sound: false,
            alertThreshold: 15,
            resetAlert: false,
            anomalyAlert: false,
            quietStart: null,
            quietEnd: null,
          },
          serverNow: new Date(nowMs).toISOString(),
        };
      }
      const db = ctx.db<typeof schema>();
      const all = await db
        .select()
        .from(schema.snapshots)
        .orderBy(asc(schema.snapshots.takenAt));
      const latest = all[all.length - 1] ?? null;
      const first = all[0] ?? null;
      const stats = computeStats(all.map(rowToSnap), nowMs, 35);
      const settings = await loadSettings(ctx);
      const alert = await loadAlertState(ctx);

      const largeFileRows = await db
        .select()
        .from(schema.largeFiles)
        .orderBy(desc(schema.largeFiles.bytes));
      const largeFilesTakenAt = await getSetting(ctx, "large_files_taken_at");
      const lastOkRaw = await getSetting(ctx, "last_sync_ok_at");
      const lastErrorRaw = await getSetting(ctx, "last_sync_error");
      const lastOkMs = lastOkRaw
        ? Number(lastOkRaw)
        : latest
          ? latest.takenAt.getTime()
          : null;
      let lastError: string | null = null;
      let lastErrorMs = 0;
      if (lastErrorRaw) {
        try {
          const parsed = JSON.parse(lastErrorRaw) as { at: number; message: string };
          lastErrorMs = parsed.at;
          lastError = parsed.message;
        } catch {
          lastError = lastErrorRaw;
        }
      }
      const syncStatus =
        lastOkMs == null
          ? "never"
          : lastErrorMs > lastOkMs
            ? "failed"
            : nowMs - lastOkMs > 75 * 60_000
              ? "delayed"
              : "normal";

      // Budget + conservative forecast.
      const remaining = latest ? 100 - latest.weeklyUsedPct : null;
      const resetMs = latest?.resetAt ? Date.parse(latest.resetAt) : null;
      const hoursLeft =
        resetMs != null ? (resetMs - nowMs) / 3600_000 : null;
      const resetPending = hoursLeft != null && hoursLeft <= 0;
      const budgetPerHour =
        remaining != null && hoursLeft != null && hoursLeft >= 1
          ? remaining / hoursLeft
          : null;
      const avg = stats.completeDayAverage;
      let forecastStatus: "enough" | "risk" | "insufficient" | "pending-reset" | "unknown" =
        "unknown";
      let projectedNeed: number | null = null;
      if (resetPending) {
        forecastStatus = "pending-reset";
      } else if (remaining == null || hoursLeft == null) {
        forecastStatus = "unknown";
      } else if (!avg || avg.sampleDays < 3) {
        forecastStatus = "insufficient";
      } else {
        projectedNeed = (avg.average / 24) * hoursLeft;
        forecastStatus = projectedNeed <= remaining ? "enough" : "risk";
      }

      return {
        privateBlocked: false,
        latest: latest ? toSnapshot(latest) : null,
        firstTakenAt: first ? first.takenAt.toISOString() : null,
        stats: {
          days: stats.days.map((d) => ({
            ...d,
            firstSnapAt: d.firstSnapAt ? new Date(d.firstSnapAt).toISOString() : null,
          })),
          todayHours: stats.todayHours,
          todayIntervals: stats.todayIntervals.slice(-24).map((iv) => ({
            from: new Date(iv.from).toISOString(),
            to: new Date(iv.to).toISOString(),
            fromUsed: iv.fromUsed,
            toUsed: iv.toUsed,
            delta: iv.delta,
            kind: iv.kind,
          })),
          crossDayUnallocated: stats.crossDayUnallocated,
          cumulativeObserved: stats.cumulativeObserved,
          correctionTotal: stats.correctionTotal,
          gapCount: stats.gapCount,
          yesterdayCompare: stats.yesterdayCompare,
          extraNetToday: stats.extraNet.today,
          extraNet7d: stats.extraNet.last7d,
          cycles: stats.cycles.map((c) => ({
            resetAt: c.resetAt ? new Date(c.resetAt).toISOString() : null,
            firstSeenAt: new Date(c.firstSeenAt).toISOString(),
            lastSeenAt: new Date(c.lastSeenAt).toISOString(),
            lastUsed: c.lastUsed,
            lastRemaining: c.lastRemaining,
            observedNet: c.observedNet,
            exhaustedObserved: c.exhaustedObserved,
            tailObserved: c.tailObserved,
            isCurrent: c.isCurrent,
            extraChange: c.extraChange,
          })),
          completeDayAverage: stats.completeDayAverage,
        },
        forecast: {
          budgetPerHour,
          hoursLeft,
          resetPending,
          status: forecastStatus,
          sampleDays: avg?.sampleDays ?? 0,
          avgDaily: avg?.average ?? null,
          projectedNeed,
        },
        sync: {
          status: syncStatus as "normal" | "delayed" | "failed" | "never",
          lastOkAt: lastOkMs ? new Date(lastOkMs).toISOString() : null,
          lastError: syncStatus === "failed" ? lastError : null,
          nextPlannedAt: lastOkMs
            ? new Date(lastOkMs + 3600_000).toISOString()
            : null,
        },
        cloud: await latestCloud(ctx).then((row) => (row ? toCloud(row) : null)),
        largeFiles:
          largeFilesTakenAt && Number.isFinite(Number(largeFilesTakenAt))
            ? {
                takenAt: new Date(Number(largeFilesTakenAt)).toISOString(),
                files: largeFileRows.map((r) => ({
                  path: r.path,
                  bytes: r.bytes,
                })),
              }
            : null,
        lowAlert: {
          threshold: settings.alertThreshold,
          state: alert.state,
          alertedThisCycle:
            latest != null &&
            alert.cycle === (latest.resetAt ?? "unknown") &&
            alert.state === "dispatched",
        },
        settings,
        serverNow: new Date(nowMs).toISOString(),
      };
    },
  }),

  refreshUsage: defineAction({
    description:
      "Syncs the latest official Muse usage and stores a snapshot if it changed (or hourly heartbeat). Throttled to once per 2 minutes unless force is true. Owner only.",
    request: z.object({
      force: z.boolean().default(false),
      source: z
        .enum(["manual", "auto", "schedule", "unknown"])
        .default("unknown"),
    }),
    response: z.object({
      synced: z.boolean(),
      inserted: z.boolean(),
      cloudSyncStarted: z.boolean(),
      alertSent: z.boolean(),
      latest: snapshotShape.nullable(),
    }),
    privileged: [contracts.measureUsage],
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return {
          synced: false,
          inserted: false,
          cloudSyncStarted: false,
          alertSent: false,
          latest: null,
        };
      }
      const db = ctx.db<typeof schema>();
      const settings = await loadSettings(ctx);
      const [last] = await db
        .select()
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.takenAt))
        .limit(1);
      if (!args.force && last && Date.now() - last.takenAt.getTime() < 120_000) {
        const cloudSyncStarted = await maybeMeasureCloud(ctx, false);
        await maybeScanLargeFiles(ctx, false);
        const alertSent = await maybeLowQuotaAlert(ctx, last, settings);
        return {
          synced: false,
          inserted: false,
          cloudSyncStarted,
          alertSent,
          latest: toSnapshot(last),
        };
      }
      let measured;
      try {
        measured = await ctx.executePrivileged(contracts.measureUsage, {});
      } catch (error) {
        await setSetting(
          ctx,
          "last_sync_error",
          JSON.stringify({
            at: Date.now(),
            message:
              error instanceof Error ? error.message : "官方用量暂时读不到。",
          }),
        );
        throw error;
      }
      const nowMs = Date.now();
      await setSetting(ctx, "last_sync_ok_at", String(nowMs));
      const measuredSnap: Snap = {
        takenAt: nowMs,
        used: measured.weeklyUsedPct,
        resetAt: measured.resetAt ? Date.parse(measured.resetAt) : null,
        extra: measured.extraRemainingTokens,
      };
      // Re-read the latest row after measuring: a concurrent refresh may
      // have landed the same reading while this one was in flight.
      const [freshLast] = await db
        .select()
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.takenAt))
        .limit(1);
      const prev = freshLast ?? last ?? null;
      const insert = shouldInsertSnapshot(
        prev ? rowToSnap(prev) : null,
        measuredSnap,
        nowMs,
      );
      let insertedRow: SnapshotRow | null = null;
      let quality = "ok";
      if (insert) {
        if (prev) {
          const kind = classifyInterval(rowToSnap(prev), measuredSnap).kind;
          quality =
            kind === "correction"
              ? "correction"
              : kind === "assumed-reset"
                ? "assumed-reset"
                : "ok";
        }
        const [row] = await db
          .insert(schema.snapshots)
          .values({
            takenAt: new Date(nowMs),
            planLabel: measured.planLabel,
            isFree: measured.isFree,
            weeklyUsedPct: measured.weeklyUsedPct,
            resetAt: measured.resetAt,
            extraUsedPct: measured.extraUsedPct,
            extraRemainingTokens: measured.extraRemainingTokens,
            diskTotalBytes: measured.diskTotalBytes,
            diskUsedBytes: measured.diskUsedBytes,
            diskAvailBytes: measured.diskAvailBytes,
            workspaceBytes: measured.workspaceBytes,
            catSpacesBytes: measured.catSpacesBytes,
            catMediaBytes: measured.catMediaBytes,
            catUserFilesBytes: measured.catUserFilesBytes,
            catOtherBytes: measured.catOtherBytes,
            source: args.source,
            quality,
          })
          .returning();
        insertedRow = row ?? null;
      }
      const cloudSyncStarted = await maybeMeasureCloud(ctx, args.force);
      await maybeScanLargeFiles(ctx, args.force);
      const alertSent = await maybeLowQuotaAlert(ctx, measured, settings);
      if (insert) {
        await maybeEventAlerts(ctx, prev, measured, quality, settings);
      }
      ctx.invalidateQueries();
      return {
        synced: true,
        inserted: insert,
        cloudSyncStarted,
        alertSent,
        latest: insertedRow
          ? toSnapshot(insertedRow)
          : prev
            ? toSnapshot(prev)
            : null,
      };
    },
  }),

  saveCloudSnapshot: defineAction({
    description:
      "Saves a cloud-disk measurement taken on the user's host (disk totals and workspace category bytes).",
    request: z.object({
      diskTotalBytes: z.number().int().positive(),
      diskUsedBytes: z.number().int().nonnegative(),
      diskAvailBytes: z.number().int().nonnegative(),
      diskFreeBytes: z.number().int().nonnegative().optional(),
      workspaceBytes: z.number().int().nonnegative(),
      catSpacesBytes: z.number().int().nonnegative(),
      catMediaBytes: z.number().int().nonnegative(),
      catUserFilesBytes: z.number().int().nonnegative(),
      catOtherBytes: z.number().int().nonnegative(),
      token: z.string().optional(),
    }),
    response: z.object({ cloud: cloudShape }),
    async handler(ctx, args) {
      await assertOwnerOrToken(ctx, "cloud_measure_token", args.token);
      const db = ctx.db<typeof schema>();
      const [inserted] = await db
        .insert(schema.cloudSnapshots)
        .values({
          takenAt: new Date(),
          diskTotalBytes: args.diskTotalBytes,
          diskUsedBytes: args.diskUsedBytes,
          diskAvailBytes: args.diskAvailBytes,
          diskFreeBytes: args.diskFreeBytes ?? null,
          workspaceBytes: args.workspaceBytes,
          catSpacesBytes: args.catSpacesBytes,
          catMediaBytes: args.catMediaBytes,
          catUserFilesBytes: args.catUserFilesBytes,
          catOtherBytes: args.catOtherBytes,
        })
        .returning();
      if (!inserted) throw new Error("云空间测量保存失败。");
      ctx.invalidateQueries();
      return { cloud: toCloud(inserted) };
    },
  }),

  scanLargeFiles: defineAction({
    description:
      "Starts a fresh scan of the largest workspace files on the user's host (throttled unless force is true). Owner only.",
    request: z.object({ force: z.boolean().default(false) }),
    response: z.object({ started: z.boolean() }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) return { started: false };
      const started = await maybeScanLargeFiles(ctx, args.force);
      return { started };
    },
  }),

  saveLargeFiles: defineAction({
    description:
      "Saves the largest-files scan taken on the user's host, replacing the previous list.",
    request: z.object({
      files: z
        .array(
          z.object({
            path: z.string().trim().min(1).max(400),
            bytes: z.number().int().nonnegative(),
          }),
        )
        .max(30),
      token: z.string().optional(),
    }),
    response: z.object({ largeFiles: largeFilesShape }),
    async handler(ctx, args) {
      await assertOwnerOrToken(ctx, "large_scan_token", args.token);
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const sorted = [...args.files].sort((a, b) => b.bytes - a.bytes);
      await db.delete(schema.largeFiles);
      if (sorted.length > 0) {
        await db.insert(schema.largeFiles).values(
          sorted.map((f) => ({ takenAt: now, path: f.path, bytes: f.bytes })),
        );
      }
      await setSetting(ctx, "large_files_taken_at", String(now.getTime()));
      ctx.invalidateQueries();
      return {
        largeFiles: { takenAt: now.toISOString(), files: sorted },
      };
    },
  }),

  updateSettings: defineAction({
    description:
      "Saves appearance and reminder settings (opacity, blur, sound, alert threshold, reset/anomaly alerts, quiet hours). Owner only.",
    request: z.object({
      opacity: z.number().min(10).max(100),
      blur: z.number().min(0).max(60),
      sound: z.boolean(),
      alertThreshold: z.number().optional(),
      resetAlert: z.boolean().optional(),
      anomalyAlert: z.boolean().optional(),
      quietStart: z.number().int().min(0).max(23).nullable().optional(),
      quietEnd: z.number().int().min(0).max(23).nullable().optional(),
    }),
    response: z.object({ settings: settingsShape }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return {
          settings: {
            opacity: 50,
            blur: 18,
            sound: false,
            alertThreshold: 15,
            resetAlert: false,
            anomalyAlert: false,
            quietStart: null,
            quietEnd: null,
          },
        };
      }
      const entries: Array<[string, string]> = [
        ["opacity", String(Math.round(args.opacity))],
        ["blur", String(Math.round(args.blur))],
        ["sound", args.sound ? "1" : "0"],
      ];
      if (args.alertThreshold != null && [5, 15, 30].includes(args.alertThreshold)) {
        entries.push(["alert_threshold", String(args.alertThreshold)]);
      }
      if (args.resetAlert != null) {
        entries.push(["reset_alert", args.resetAlert ? "1" : "0"]);
      }
      if (args.anomalyAlert != null) {
        entries.push(["anomaly_alert", args.anomalyAlert ? "1" : "0"]);
      }
      const db = ctx.db<typeof schema>();
      for (const [key, value] of entries) {
        await db
          .insert(schema.settings)
          .values({ key, value })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      }
      for (const [key, value] of [
        ["quiet_start", args.quietStart],
        ["quiet_end", args.quietEnd],
      ] as const) {
        if (value === undefined) continue;
        if (value === null) {
          await db.delete(schema.settings).where(eq(schema.settings.key, key));
        } else {
          await setSetting(ctx, key, String(value));
        }
      }
      ctx.invalidateQueries();
      return { settings: await loadSettings(ctx) };
    },
  }),
} satisfies ActionsModule;
