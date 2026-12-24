// Pure statistics engine for the usage panel.
//
// Official data is only: weekly used %, reset instant, extra-token balance.
// Everything else (today / hourly / trend / cumulative) is derived from
// differences between consecutive snapshots and labelled as observed /
// estimated in the UI. Rules (V2.0 review):
// - First snapshot is a baseline only; it never counts as consumption.
// - Same-cycle drops are signed corrections, never silently dropped and
//   never treated as a reset.
// - A confirmed reset (official reset instant advanced) starts a new cycle
//   from zero; the old cycle's unobserved tail stays unknown, never filled
//   up to 100%.
// - Intervals that span multiple hours are not dumped into the last hour;
//   intervals that span midnight are "cross-day unallocated", counted once
//   in the cumulative total but in neither day.
// - Daily averages only use complete, reconcilable days.
// All natural-day reasoning is Asia/Shanghai (UTC+8, no DST).

export interface Snap {
  takenAt: number; // ms epoch (UTC instant)
  used: number; // official weekly used %
  resetAt: number | null; // ms epoch
  extra: number | null; // extra token balance
}

export type IntervalKind = "normal" | "correction" | "reset" | "assumed-reset";

export interface Interval {
  from: number;
  to: number;
  fromUsed: number;
  toUsed: number;
  /** Signed observed change in weekly-quota percentage points. */
  delta: number;
  kind: IntervalKind;
  /** Reset instant of the cycle this interval's consumption belongs to. */
  cycleResetAt: number | null;
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const SHANGHAI_OFFSET = 8 * HOUR;

export function shanghaiDateKey(ms: number): string {
  const d = new Date(ms + SHANGHAI_OFFSET);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function shanghaiHour(ms: number): number {
  return new Date(ms + SHANGHAI_OFFSET).getUTCHours();
}

/** UTC ms of Shanghai midnight at the start of dateKey (YYYY-MM-DD). */
export function dayStartMs(dateKey: string): number {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  return Date.UTC(y, m - 1, d) - SHANGHAI_OFFSET;
}

export function shiftDateKey(dateKey: string, days: number): string {
  const start = dayStartMs(dateKey) + days * DAY;
  return shanghaiDateKey(start + HOUR); // safely inside the target day
}

export function classifyInterval(prev: Snap, next: Snap): Interval {
  const base = {
    from: prev.takenAt,
    to: next.takenAt,
    fromUsed: prev.used,
    toUsed: next.used,
  };
  const resetAdvanced =
    prev.resetAt != null && next.resetAt != null && next.resetAt > prev.resetAt;
  if (resetAdvanced) {
    // Confirmed new cycle: consumption since the reset is what the new
    // cycle already shows. The old cycle's tail after prev stays unknown.
    return { ...base, delta: next.used, kind: "reset", cycleResetAt: next.resetAt };
  }
  if (next.used >= prev.used) {
    return {
      ...base,
      delta: next.used - prev.used,
      kind: "normal",
      cycleResetAt: next.resetAt,
    };
  }
  // Used % went down without a confirmed reset advance.
  const pastOldReset =
    prev.resetAt != null && next.takenAt >= prev.resetAt;
  if (pastOldReset || (prev.resetAt == null && next.resetAt == null)) {
    // Likely a new cycle whose reset instant the source has not updated
    // (or never publishes). Count the new cycle's observed use, flagged.
    return {
      ...base,
      delta: next.used,
      kind: "assumed-reset",
      cycleResetAt: next.resetAt,
    };
  }
  // Same cycle, before reset: an official correction. Keep it signed so a
  // full cycle reconciles as last - first.
  return {
    ...base,
    delta: next.used - prev.used,
    kind: "correction",
    cycleResetAt: next.resetAt,
  };
}

export function buildIntervals(snaps: Snap[]): Interval[] {
  const sorted = [...snaps].sort((a, b) => a.takenAt - b.takenAt);
  const out: Interval[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const next = sorted[i];
    if (prev && next) out.push(classifyInterval(prev, next));
  }
  return out;
}

export interface DayStat {
  dateKey: string;
  /** Allocated observed consumption (percentage points). */
  value: number;
  /** Portion inside the day that could not be assigned to an hour. */
  hourUnallocated: number;
  recorded: boolean;
  complete: boolean;
  isToday: boolean;
  /** A cross-midnight interval touches this day: total is a lower bound. */
  crossDayGap: boolean;
  /** Recording started mid-day (no baseline before midnight). */
  partialStart: boolean;
  firstSnapAt: number | null;
}

export interface CycleStat {
  resetAt: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
  lastUsed: number;
  lastRemaining: number;
  observedNet: number;
  exhaustedObserved: boolean;
  /** Last observation close to the reset instant (tail mostly observed). */
  tailObserved: boolean;
  isCurrent: boolean;
  extraChange: number | null;
}

export interface Stats {
  intervals: Interval[];
  days: DayStat[]; // oldest -> newest, ending today
  today: DayStat;
  todayHours: number[]; // 24 allocated hourly values
  todayIntervals: Interval[];
  crossDayUnallocated: number;
  cumulativeObserved: number;
  correctionTotal: number;
  gapCount: number; // intervals longer than 3h
  firstSnapAt: number | null;
  yesterdayCompare: {
    comparable: boolean;
    todaySoFar: number | null;
    yesterdaySamePeriod: number | null;
  };
  extraNet: {
    today: number | null;
    last7d: number | null;
  };
  cycles: CycleStat[]; // newest first
  completeDayAverage: { average: number; sampleDays: number; windowDays: number } | null;
}

function allocate(
  intervals: Interval[],
  snaps: Snap[],
): {
  byDay: Map<string, { value: number; hourUnallocated: number; crossDayGap: boolean }>;
  hoursByDay: Map<string, number[]>;
  crossDayUnallocated: number;
} {
  const byDay = new Map<string, { value: number; hourUnallocated: number; crossDayGap: boolean }>();
  const hoursByDay = new Map<string, number[]>();
  let crossDayUnallocated = 0;
  const dayOf = (key: string) => {
    let entry = byDay.get(key);
    if (!entry) {
      entry = { value: 0, hourUnallocated: 0, crossDayGap: false };
      byDay.set(key, entry);
    }
    return entry;
  };
  // Old reset instant per reset interval: the previous snapshot's resetAt.
  const sorted = [...snaps].sort((a, b) => a.takenAt - b.takenAt);
  const prevResetByTo = new Map<number, number | null>();
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const next = sorted[i];
    if (prev && next) prevResetByTo.set(next.takenAt, prev.resetAt);
  }

  for (const iv of intervals) {
    if (iv.delta === 0) continue;
    // Effective consumption window start: for a reset, consumption happened
    // after the old reset instant, not after the previous snapshot.
    let effFrom = iv.from;
    if (iv.kind === "reset" || iv.kind === "assumed-reset") {
      const oldReset = prevResetByTo.get(iv.to);
      if (oldReset != null && oldReset > iv.from && oldReset <= iv.to) {
        effFrom = oldReset;
      }
    }
    const fromDay = shanghaiDateKey(effFrom);
    const toDay = shanghaiDateKey(iv.to);
    if (fromDay !== toDay) {
      crossDayUnallocated += iv.delta;
      dayOf(fromDay).crossDayGap = true;
      dayOf(toDay).crossDayGap = true;
      continue;
    }
    const entry = dayOf(toDay);
    entry.value += iv.delta;
    if (shanghaiHour(effFrom) === shanghaiHour(iv.to) && iv.to - effFrom <= HOUR) {
      let hours = hoursByDay.get(toDay);
      if (!hours) {
        hours = new Array<number>(24).fill(0);
        hoursByDay.set(toDay, hours);
      }
      const h = shanghaiHour(iv.to);
      hours[h] = (hours[h] ?? 0) + iv.delta;
    } else {
      entry.hourUnallocated += iv.delta;
    }
  }
  return { byDay, hoursByDay, crossDayUnallocated };
}

function isCompleteDay(
  dateKey: string,
  snaps: Snap[],
  crossDayGap: boolean,
  nowMs: number,
): boolean {
  const start = dayStartMs(dateKey);
  const end = start + DAY;
  if (end > nowMs) return false; // today / future: never complete
  if (crossDayGap) return false;
  const sorted = [...snaps].sort((a, b) => a.takenAt - b.takenAt);
  const baseline = [...sorted].reverse().find((s) => s.takenAt <= start);
  if (!baseline || start - baseline.takenAt > 90 * 60_000) return false;
  const after = sorted.find((s) => s.takenAt >= end);
  if (after && after.takenAt - end <= 90 * 60_000) return true;
  const lastInDay = [...sorted].reverse().find((s) => s.takenAt < end && s.takenAt >= start);
  return lastInDay != null && end - lastInDay.takenAt <= 90 * 60_000;
}

/** Observed consumption of one day from midnight to a minute-of-day cutoff. */
function observedUntil(
  dateKey: string,
  cutoffMinute: number,
  snaps: Snap[],
  intervals: Interval[],
): number | null {
  const start = dayStartMs(dateKey);
  const cutoff = start + cutoffMinute * 60_000;
  const sorted = [...snaps].sort((a, b) => a.takenAt - b.takenAt);
  const baseline = [...sorted].reverse().find((s) => s.takenAt <= start);
  if (!baseline || start - baseline.takenAt > 90 * 60_000) return null;
  // Need an observation near the cutoff so both days cover the same span.
  const nearCutoff = sorted.some(
    (s) => Math.abs(s.takenAt - cutoff) <= 35 * 60_000 && s.takenAt >= start,
  );
  if (!nearCutoff) return null;
  let total = 0;
  for (const iv of intervals) {
    if (iv.delta === 0) continue;
    if (iv.to <= start) continue;
    if (iv.from < start && iv.kind !== "reset" && iv.kind !== "assumed-reset") {
      // Interval straddling midnight into this day: not attributable.
      if (iv.to > start) return null;
      continue;
    }
    if (iv.to > cutoff) {
      // An interval ending shortly after the cutoff counts for both days
      // alike; a long interval straddling it makes the span incomparable.
      const straddles = iv.from < cutoff;
      if (straddles && (iv.to - cutoff > 35 * 60_000 || cutoff - iv.from > 35 * 60_000)) {
        return null;
      }
      if (!straddles) continue;
    }
    total += iv.delta;
  }
  return total;
}

function extraNetInWindow(snaps: Snap[], fromMs: number, toMs: number): number | null {
  const inWindow = [...snaps]
    .sort((a, b) => a.takenAt - b.takenAt)
    .filter((s) => s.extra != null && s.takenAt >= fromMs && s.takenAt <= toMs);
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  if (!first || !last || first === last) return null;
  return (last.extra ?? 0) - (first.extra ?? 0);
}

export function computeStats(snapsIn: Snap[], nowMs: number, windowDays = 35): Stats {
  const snaps = [...snapsIn].sort((a, b) => a.takenAt - b.takenAt);
  const intervals = buildIntervals(snaps);
  const { byDay, hoursByDay, crossDayUnallocated } = allocate(intervals, snaps);

  const todayKey = shanghaiDateKey(nowMs);
  const firstSnapAt = snaps[0]?.takenAt ?? null;
  const firstDayKey = firstSnapAt != null ? shanghaiDateKey(firstSnapAt) : null;

  const days: DayStat[] = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const key = shiftDateKey(todayKey, -i);
    const entry = byDay.get(key);
    const start = dayStartMs(key);
    const end = start + DAY;
    const daySnaps = snaps.filter((s) => s.takenAt >= start && s.takenAt < end);
    const hasBaseline = snaps.some((s) => s.takenAt < start);
    days.push({
      dateKey: key,
      value: entry?.value ?? 0,
      hourUnallocated: entry?.hourUnallocated ?? 0,
      recorded: firstDayKey != null && key >= firstDayKey,
      complete: isCompleteDay(key, snaps, entry?.crossDayGap ?? false, nowMs),
      isToday: key === todayKey,
      crossDayGap: entry?.crossDayGap ?? false,
      partialStart: !hasBaseline && daySnaps.length > 0,
      firstSnapAt: daySnaps[0]?.takenAt ?? null,
    });
  }
  const today = days[days.length - 1] ?? {
    dateKey: todayKey,
    value: 0,
    hourUnallocated: 0,
    recorded: false,
    complete: false,
    isToday: true,
    crossDayGap: false,
    partialStart: false,
    firstSnapAt: null,
  };

  const todayStart = dayStartMs(todayKey);
  const todayIntervals = intervals.filter((iv) => iv.to > todayStart && iv.to <= nowMs + HOUR);
  const cutoffMinute = Math.floor((nowMs - todayStart) / 60_000);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const todaySoFar = observedUntil(todayKey, cutoffMinute, snaps, intervals);
  const yesterdaySame = observedUntil(yesterdayKey, cutoffMinute, snaps, intervals);

  // Cycles grouped by official reset instant.
  const cycleMap = new Map<string, { snaps: Snap[]; resetAt: number | null }>();
  for (const s of snaps) {
    const key = s.resetAt != null ? String(s.resetAt) : "unknown";
    let group = cycleMap.get(key);
    if (!group) {
      group = { snaps: [], resetAt: s.resetAt };
      cycleMap.set(key, group);
    }
    group.snaps.push(s);
  }
  const latestReset = snaps[snaps.length - 1]?.resetAt ?? null;
  const cycles: CycleStat[] = [...cycleMap.values()]
    .map((group) => {
      const first = group.snaps[0];
      const last = group.snaps[group.snaps.length - 1];
      const observedNet = intervals
        .filter((iv) => iv.cycleResetAt === group.resetAt)
        .reduce((sum, iv) => sum + iv.delta, 0);
      const extras = group.snaps.filter((s) => s.extra != null);
      return {
        resetAt: group.resetAt,
        firstSeenAt: first?.takenAt ?? 0,
        lastSeenAt: last?.takenAt ?? 0,
        lastUsed: last?.used ?? 0,
        lastRemaining: 100 - (last?.used ?? 0),
        observedNet,
        exhaustedObserved: (last?.used ?? 0) >= 100,
        tailObserved:
          group.resetAt != null &&
          last != null &&
          group.resetAt - last.takenAt <= 2 * HOUR &&
          group.resetAt - last.takenAt >= -HOUR,
        isCurrent: group.resetAt === latestReset,
        extraChange:
          extras.length >= 2
            ? (extras[extras.length - 1]?.extra ?? 0) - (extras[0]?.extra ?? 0)
            : null,
      };
    })
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt);

  const completeDays = days.filter((d) => d.complete);
  const completeDayAverage =
    completeDays.length > 0
      ? {
          average:
            completeDays.reduce((sum, d) => sum + d.value, 0) / completeDays.length,
          sampleDays: completeDays.length,
          windowDays,
        }
      : null;

  return {
    intervals,
    days,
    today,
    todayHours: hoursByDay.get(todayKey) ?? new Array<number>(24).fill(0),
    todayIntervals,
    crossDayUnallocated,
    cumulativeObserved: intervals.reduce((sum, iv) => sum + iv.delta, 0),
    correctionTotal: intervals
      .filter((iv) => iv.kind === "correction")
      .reduce((sum, iv) => sum + iv.delta, 0),
    gapCount: intervals.filter((iv) => iv.to - iv.from > 3 * HOUR).length,
    firstSnapAt,
    yesterdayCompare: {
      comparable: todaySoFar != null && yesterdaySame != null,
      todaySoFar,
      yesterdaySamePeriod: yesterdaySame,
    },
    extraNet: {
      today: extraNetInWindow(snaps, todayStart, nowMs),
      last7d: extraNetInWindow(snaps, nowMs - 7 * DAY, nowMs),
    },
    cycles,
    completeDayAverage,
  };
}

/**
 * Whether a fresh measurement should be stored. Identical readings inside
 * the heartbeat window are dropped, which makes concurrent refreshes and
 * refresh spam idempotent; a changed value always lands immediately.
 */
export function shouldInsertSnapshot(
  last: Snap | null,
  measured: Snap,
  nowMs: number,
  heartbeatMs = 55 * 60_000,
): boolean {
  if (!last) return true;
  const changed =
    last.used !== measured.used ||
    last.resetAt !== measured.resetAt ||
    last.extra !== measured.extra;
  if (changed) return true;
  return nowMs - last.takenAt >= heartbeatMs;
}

export type AlertDecision = "send" | "retry" | "none";

/**
 * Low-quota alert state machine. Exactly at the threshold does not fire.
 * One alert per confirmed cycle; a failed dispatch may retry a bounded
 * number of times; a dispatched alert never re-fires in the same cycle.
 */
export function alertDecision(args: {
  remaining: number;
  threshold: number;
  cycleKey: string;
  alertedCycle: string | null;
  state: "none" | "pending" | "dispatched" | "failed";
  attempts: number;
  inQuietHours: boolean;
}): AlertDecision {
  if (args.remaining >= args.threshold) return "none";
  if (args.alertedCycle === args.cycleKey && args.state === "dispatched") {
    return "none";
  }
  if (args.inQuietHours) return "none"; // deferred; re-checked after quiet hours
  if (args.alertedCycle === args.cycleKey && args.state === "failed") {
    return args.attempts < 3 ? "retry" : "none";
  }
  return "send";
}
