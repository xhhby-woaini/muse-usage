import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import {
  Bell,
  BellRing,
  ChevronRight,
  Cloud,
  Copy,
  Gift,
  RefreshCw,
  Settings2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { api, type ApiResponse } from "./api";

type Dashboard = ApiResponse<typeof api, "getDashboard">;
type Latest = NonNullable<Dashboard["latest"]>;
type Settings = Dashboard["settings"];
type DayStat = Dashboard["stats"]["days"][number];

const TZ = "Asia/Shanghai";
const BLUE = "#0a84ff";
const ORANGE = "#ff9f0a";
const CYAN = "#32ade6";
const GREY = "#8e8e93";

/* ---------- formatting ---------- */

function fmtPct(n: number): string {
  const v = Math.round(n * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function trimNum(n: number): string {
  const v = Math.round(n * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** 额外 token 中文单位：万 / 亿（中文单位，不用 b/w）。 */
function fmtTokens(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e8) return `${trimNum(n / 1e8)} 亿`;
  if (abs >= 1e4) return `${trimNum(n / 1e4)} 万`;
  return String(Math.round(n));
}

function fmtBytes(bytes: number): { value: string; unit: string } {
  if (bytes >= 1e9) return { value: trimNum(bytes / 1e9), unit: "GB" };
  if (bytes >= 1e6) return { value: trimNum(bytes / 1e6), unit: "MB" };
  if (bytes >= 1e3) return { value: trimNum(bytes / 1e3), unit: "KB" };
  return { value: String(bytes), unit: "B" };
}
function bytesText(bytes: number): string {
  const b = fmtBytes(bytes);
  return `${b.value} ${b.unit}`;
}

/* ---------- Shanghai date helpers ---------- */

const partsFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function shanghaiParts(iso: string | Date): {
  dateKey: string;
  hour: number;
  month: number;
  day: number;
  hourMin: string;
} {
  const date = typeof iso === "string" ? new Date(iso) : iso;
  const parts = Object.fromEntries(
    partsFmt.formatToParts(date).map((p) => [p.type, p.value]),
  );
  const y = parts.year ?? "1970";
  const m = parts.month ?? "01";
  const d = parts.day ?? "01";
  return {
    dateKey: `${y}-${m}-${d}`,
    hour: Number(parts.hour ?? 0) % 24,
    month: Number(m),
    day: Number(d),
    hourMin: `${parts.hour ?? "00"}:${parts.minute ?? "00"}`,
  };
}

function dateKeyLabel(dateKey: string): string {
  const [, m = "1", d = "1"] = dateKey.split("-");
  return `${Number(m)}/${Number(d)}`;
}

function timeLabel(iso: string): string {
  const p = shanghaiParts(iso);
  return `${dateKeyLabel(p.dateKey)} ${p.hourMin}`;
}

/* ---------- sound & motion ---------- */

function useTick(enabled: boolean) {
  const ctxRef = useRef<AudioContext | null>(null);
  return (freq = 880, delay = 0) => {
    if (!enabled) return;
    try {
      ctxRef.current ??= new AudioContext();
      const ctx = ctxRef.current;
      if (ctx.state === "suspended") void ctx.resume();
      const t = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.035, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.1);
    } catch {
      // Sound is decorative; never let it break the panel.
    }
  };
}

function useCountUp(target: number): number {
  const [value, setValue] = useState(target);
  const fromRef = useRef(target);
  useEffect(() => {
    const from = fromRef.current;
    if (from === target) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      fromRef.current = target;
      setValue(target);
      return;
    }
    let start: number | null = null;
    let raf = 0;
    const step = (now: number) => {
      start ??= now;
      const p = Math.max(0, Math.min(1, (now - start) / 650));
      const eased = 1 - Math.pow(1 - p, 3);
      setValue(from + (target - from) * eased);
      if (p < 1) raf = requestAnimationFrame(step);
      else fromRef.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return value;
}

/* ---------- chart ---------- */

type BarItem = {
  key: string;
  label: string;
  ariaLabel: string;
  value: number;
  color: string;
  recorded: boolean;
  /** Future slot: draw no bar at all. */
  future?: boolean;
  /** Today marker: outline ring around the bar. */
  outline?: boolean;
};

function niceScale(maxValue: number): { scale: number; step: number } {
  const raw = Math.max(4, maxValue * 1.15);
  const steps = [1, 2, 2.5, 5, 10, 20, 25, 50, 100];
  const step = steps.find((s) => s * 4 >= raw) ?? 100;
  return { scale: step * 4, step };
}

function BarChart({
  items,
  selectedKey,
  onSelect,
  average,
  height = 150,
}: {
  items: BarItem[];
  selectedKey: string | null;
  onSelect: (key: string) => void;
  average?: number;
  height?: number;
}) {
  const maxValue = Math.max(0, ...items.map((i) => i.value), average ?? 0);
  const { scale, step } = niceScale(maxValue);
  const ticks = [0, 1, 2, 3, 4].map((i) => i * step);
  return (
    <div>
      <div className="relative pr-10" style={{ height }}>
        {ticks.map((tick) => (
          <div
            key={tick}
            className="absolute right-0 left-0 flex items-center"
            style={{ bottom: `${(tick / scale) * 100}%` }}
          >
            <div
              className="h-px flex-1"
              style={{
                background:
                  tick === 0
                    ? "var(--border)"
                    : "color-mix(in srgb, var(--border) 55%, transparent)",
              }}
            />
            <span className="w-10 pr-0 pl-2 text-right text-[11px] text-[var(--dim)] tabular-nums">
              {fmtPct(tick)}%
            </span>
          </div>
        ))}
        {average != null && average > 0 && (
          <div
            className="pointer-events-none absolute right-10 left-0 border-t border-dashed"
            style={{
              bottom: `${Math.min(100, (average / scale) * 100)}%`,
              borderColor: "var(--dim)",
            }}
            aria-hidden
          />
        )}
        <div className="absolute inset-y-0 right-10 left-0 flex items-end">
          {items.map((item) => {
            const dimmed = selectedKey != null && selectedKey !== item.key;
            const barH = item.future
              ? 0
              : item.value > 0
                ? Math.max(4, (item.value / scale) * height)
                : 3;
            return (
              <button
                key={item.key}
                type="button"
                aria-label={item.ariaLabel}
                aria-pressed={selectedKey === item.key}
                onClick={() => onSelect(item.key)}
                className="flex h-full min-w-0 flex-1 items-end justify-center"
                style={{ minHeight: 0 }}
              >
                <span
                  className="bar-grow block rounded-t-[4px]"
                  style={{
                    height: barH,
                    width: items.length > 14 ? "62%" : "min(24px, 68%)",
                    background:
                      item.value <= 0 || dimmed
                        ? "var(--bar-grey)"
                        : `linear-gradient(180deg, ${item.color}, ${item.color}b3)`,
                    opacity: item.recorded ? 1 : 0.4,
                    boxShadow: item.outline
                      ? "0 0 0 1.5px var(--text)"
                      : undefined,
                  }}
                />
              </button>
            );
          })}
        </div>
      </div>
      <div className="mt-1.5 flex pr-10">
        {items.map((item) => (
          <div
            key={item.key}
            className={`min-w-0 flex-1 text-center text-[11px] whitespace-nowrap tabular-nums ${
              selectedKey === item.key
                ? "font-semibold text-[var(--text)]"
                : "text-[var(--dim)]"
            }`}
          >
            {item.label}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------- small pieces ---------- */

function Card({
  children,
  delay = 0,
  className = "",
}: {
  children: ReactNode;
  delay?: number;
  className?: string;
}) {
  return (
    <section
      className={`glass card-in p-5 sm:p-6 ${className}`}
      style={{ animationDelay: `${delay}ms` }}
    >
      {children}
    </section>
  );
}

function CategoryRow({
  color,
  name,
  value,
}: {
  color: string;
  name: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-2.5 border-t border-[var(--border)] py-2.5 first:border-t-0">
      <span
        className="h-3.5 w-3.5 shrink-0 rounded-[4px]"
        style={{ background: color }}
        aria-hidden
      />
      <span className="flex-1 text-[15px]">{name}</span>
      <span className="text-[15px] text-[var(--dim)] tabular-nums">{value}</span>
    </div>
  );
}

function ExactRow({
  label,
  value,
  unit,
}: {
  label: string;
  value: string;
  unit?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-[var(--border)] py-2 first:border-t-0">
      <dt className="shrink-0 text-sm text-[var(--dim)]">{label}</dt>
      <dd className="text-right font-mono text-[13px] whitespace-nowrap tabular-nums sm:text-sm">
        {value}
        {unit && (
          <span className="ml-1 font-sans text-xs text-[var(--dim)]">{unit}</span>
        )}
      </dd>
    </div>
  );
}

function Switch({
  checked,
  onToggle,
  label,
}: {
  checked: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className="relative h-[31px] w-[51px] shrink-0 rounded-full transition-colors"
      style={{
        background: checked ? "#34c759" : "var(--track)",
        minHeight: 0,
      }}
    >
      <span
        className="absolute top-[2px] h-[27px] w-[27px] rounded-full bg-white shadow transition-all"
        style={{ left: checked ? 22 : 2 }}
      />
    </button>
  );
}

/* ---------- app ---------- */

const DEFAULT_SETTINGS: Settings = {
  opacity: 50,
  blur: 18,
  sound: true,
  alertThreshold: 15,
  resetAlert: false,
  anomalyAlert: false,
  quietStart: null,
  quietEnd: null,
};

export function App() {
  const queryClient = useQueryClient();
  const scanWaitRef = useRef<number | null>(null);
  const dashboard = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => api.getDashboard({}),
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d || !d.cloud || !d.largeFiles) return 15_000;
      if (scanWaitRef.current && Date.now() - scanWaitRef.current < 180_000)
        return 8_000;
      return 5 * 60 * 1000;
    },
  });
  const [notice, setNotice] = useState("");
  const [syncDetailOpen, setSyncDetailOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [extraOpen, setExtraOpen] = useState(false);
  const [cloudExactOpen, setCloudExactOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [scanWaitSince, setScanWaitSince] = useState<number | null>(null);
  const [paidOpen, setPaidOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [cyclesOpen, setCyclesOpen] = useState(false);
  const [trendRange, setTrendRange] = useState<7 | 14 | 30 | "cycle">(7);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [localSettings, setLocalSettings] = useState<Settings | null>(null);

  const settings = localSettings ?? dashboard.data?.settings ?? DEFAULT_SETTINGS;
  const tick = useTick(settings.sound);

  // 1s tick for the countdown; corrected immediately on foreground return.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now());
        void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [queryClient]);

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["dashboard"] });

  const refresh = useMutation({
    mutationFn: (args: { force: boolean; source: "manual" | "auto" }) =>
      api.refreshUsage(args),
    onSuccess: (data, args) => {
      if (args.force) {
        tick(880);
        tick(1318, 0.09);
      }
      setNotice(
        data.alertSent
          ? `剩余低于 ${settings.alertThreshold}%，已在主聊天提醒。`
          : "",
      );
      void invalidate();
    },
    onError: (error) => {
      setNotice(
        error instanceof Error ? error.message : "同步失败，稍后再试。",
      );
    },
  });

  const scanBaselineRef = useRef<string | null>(null);
  const scanFiles = useMutation({
    mutationFn: (force: boolean) => api.scanLargeFiles({ force }),
    onSuccess: (data) => {
      if (data.started) {
        scanBaselineRef.current =
          dashboard.data?.largeFiles?.takenAt ?? null;
        scanWaitRef.current = Date.now();
        setScanWaitSince(Date.now());
      }
      void invalidate();
    },
    onError: () => setNotice("扫描没启动，稍后再试。"),
  });

  const largeFilesTakenAt = dashboard.data?.largeFiles?.takenAt ?? null;
  useEffect(() => {
    if (scanWaitSince == null) return;
    if (
      largeFilesTakenAt != null &&
      largeFilesTakenAt !== scanBaselineRef.current
    ) {
      scanWaitRef.current = null;
      setScanWaitSince(null);
      return;
    }
    const id = setTimeout(
      () => {
        scanWaitRef.current = null;
        setScanWaitSince(null);
      },
      Math.max(0, scanWaitSince + 180_000 - Date.now()),
    );
    return () => clearTimeout(id);
  }, [scanWaitSince, largeFilesTakenAt]);

  const saveSettings = useMutation({
    mutationFn: (s: Settings) => api.updateSettings(s),
    onError: () => setNotice("设置没保存，稍后再试。"),
  });
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const applySettings = (s: Settings) => {
    setLocalSettings(s);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => saveSettings.mutate(s), 500);
  };

  // 打开自动同步最新数据（服务端 2 分钟内去重）。
  const autoSynced = useRef(false);
  useEffect(() => {
    if (autoSynced.current) return;
    autoSynced.current = true;
    refresh.mutate({ force: false, source: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const data = dashboard.data;
  const latest = data?.latest ?? null;
  const today: DayStat | null = useMemo(() => {
    if (!data) return null;
    return (
      data.stats.days.find((d) => d.isToday) ??
      data.stats.days[data.stats.days.length - 1] ??
      null
    );
  }, [data]);

  const remaining = latest ? 100 - latest.weeklyUsedPct : 0;
  const animatedRemaining = useCountUp(remaining);

  const glassVars = {
    "--glass-opacity": `${settings.opacity}%`,
    "--glass-blur": `${settings.blur}px`,
  } as CSSProperties;

  const selectWithFeedback = (fn: () => void) => {
    tick(740);
    navigator.vibrate?.(6);
    fn();
  };

  const sync = data?.sync;
  const syncText = refresh.isPending
    ? "正在同步最新用量…"
    : !sync || sync.status === "never"
      ? "尚未同步"
      : sync.status === "failed"
        ? `同步失败 · 上次成功 ${sync.lastOkAt ? timeLabel(sync.lastOkAt) : "—"}`
        : sync.status === "delayed"
          ? `同步延迟 · 上次成功 ${sync.lastOkAt ? timeLabel(sync.lastOkAt) : "—"}`
          : `同步正常 · ${sync.lastOkAt ? timeLabel(sync.lastOkAt) : ""} 更新`;

  return (
    <div className="aurora min-h-screen text-[var(--text)]" style={glassVars}>
      <SafeAreaTopScrim backgroundColor="transparent" />
      <main className="mx-auto w-full max-w-[720px] px-4 pt-3 pb-10 sm:px-6">
        {/* 同步状态行 */}
        <div className="flex items-center gap-3 py-2">
          <button
            type="button"
            aria-expanded={syncDetailOpen}
            aria-label="同步状态详情"
            onClick={() => setSyncDetailOpen((v) => !v)}
            className="flex-1 text-left text-sm text-[var(--dim)]"
            style={{ minHeight: 0 }}
          >
            <span role="status">{syncText}</span>
          </button>
          <button
            type="button"
            aria-label="立即同步"
            disabled={refresh.isPending}
            onClick={() => refresh.mutate({ force: true, source: "manual" })}
            className="glass-btn flex h-11 w-11 items-center justify-center rounded-full"
          >
            <RefreshCw
              size={19}
              className={refresh.isPending ? "spinning" : ""}
              aria-hidden
            />
          </button>
          <button
            type="button"
            aria-label="设置"
            onClick={() => selectWithFeedback(() => setSettingsOpen(true))}
            className="glass-btn flex h-11 w-11 items-center justify-center rounded-full"
          >
            <Settings2 size={19} aria-hidden />
          </button>
        </div>
        {syncDetailOpen && sync && (
          <p className="glass mb-4 px-4 py-3 text-sm leading-relaxed text-[var(--dim)] tabular-nums">
            上次同步 {sync.lastOkAt ? timeLabel(sync.lastOkAt) : "暂无"}
            {sync.nextPlannedAt &&
              `；下次约 ${timeLabel(sync.nextPlannedAt)}（每小时一次）`}
            {sync.lastError && `；失败原因：${sync.lastError}`}
            。
          </p>
        )}

        {notice && (
          <p
            role="alert"
            className="glass mb-4 px-4 py-3 text-sm text-[#d70015] dark:text-[#ff6961]"
          >
            {notice}
          </p>
        )}

        {data?.privateBlocked && (
          <Card>
            <div className="py-6 text-center">
              <p className="font-medium">这是私人用量数据</p>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                仅本人可见。
              </p>
            </div>
          </Card>
        )}

        {!latest && !data?.privateBlocked && (
          <Card>
            {dashboard.isPending || refresh.isPending ? (
              <p className="py-10 text-center text-[var(--dim)]">
                正在同步…
              </p>
            ) : (
              <div className="py-6 text-center">
                <p className="text-[var(--dim)]">
                  暂无数据，请再同步一次。
                </p>
                <button
                  type="button"
                  onClick={() =>
                    refresh.mutate({ force: true, source: "manual" })
                  }
                  className="mt-4 rounded-full bg-[var(--accent)] px-5 py-2.5 font-medium text-white"
                >
                  立即同步
                </button>
              </div>
            )}
          </Card>
        )}

        {latest && data && today && (
          <div className="flex flex-col gap-4">
            <RemainingCard
              latest={latest}
              remaining={remaining}
              animatedRemaining={animatedRemaining}
              nowMs={nowMs}
              forecast={data.forecast}
              lowAlert={data.lowAlert}
              onOpenSettings={() =>
                selectWithFeedback(() => setSettingsOpen(true))
              }
            />
            <TodayCard
              data={data}
              today={today}
              nowMs={nowMs}
              selectedHour={selectedHour}
              onSelectHour={(h) =>
                selectWithFeedback(() =>
                  setSelectedHour((cur) => (cur === h ? null : h)),
                )
              }
            />
            <ExtraTokenCard
              latest={latest}
              data={data}
              open={extraOpen}
              onToggle={() => selectWithFeedback(() => setExtraOpen((v) => !v))}
            />
            <TrendCard
              data={data}
              range={trendRange}
              onRange={(r) =>
                selectWithFeedback(() => {
                  setTrendRange(r);
                  setSelectedDay(null);
                })
              }
              selectedDay={selectedDay}
              onSelectDay={(key) =>
                selectWithFeedback(() =>
                  setSelectedDay((cur) => (cur === key ? null : key)),
                )
              }
              cyclesOpen={cyclesOpen}
              onToggleCycles={() =>
                selectWithFeedback(() => setCyclesOpen((v) => !v))
              }
            />
            <CloudCard
              cloud={data.cloud}
              exactOpen={cloudExactOpen}
              onToggleExact={() =>
                selectWithFeedback(() => setCloudExactOpen((v) => !v))
              }
              largeFiles={data.largeFiles}
              filesOpen={filesOpen}
              onToggleFiles={() =>
                selectWithFeedback(() => {
                  const next = !filesOpen;
                  setFilesOpen(next);
                  if (next) scanFiles.mutate(false);
                })
              }
              showAllFiles={showAllFiles}
              onToggleShowAll={() =>
                selectWithFeedback(() => setShowAllFiles((v) => !v))
              }
              scanning={scanWaitSince != null || scanFiles.isPending}
              onRescan={() => scanFiles.mutate(true)}
            />
            <PaidFooter
              latest={latest}
              open={paidOpen}
              onToggle={() => selectWithFeedback(() => setPaidOpen((v) => !v))}
            />
            <AboutFooter
              open={aboutOpen}
              onToggle={() => selectWithFeedback(() => setAboutOpen((v) => !v))}
            />
          </div>
        )}
      </main>

      {settingsOpen && (
        <SettingsSheet
          settings={settings}
          onChange={applySettings}
          onClose={() => setSettingsOpen(false)}
          tick={tick}
        />
      )}
    </div>
  );
}

/* ---------- 1. 本周剩余 + 预算/预测 ---------- */

function countdownText(diffMs: number): string {
  const totalSec = Math.max(0, Math.floor(diffMs / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  // Two units only, so the line stays inside the card on phones:
  // ≥24h → days + hours, ≥1h → hours + mins, <1h → mins + secs.
  if (days >= 1) return `还剩 ${days} 天 ${hours} 小时`;
  if (hours >= 1) return `还剩 ${hours} 小时 ${mins} 分`;
  return `还剩 ${mins} 分 ${secs} 秒`;
}

function RemainingCard({
  latest,
  remaining,
  animatedRemaining,
  nowMs,
  forecast,
  lowAlert,
  onOpenSettings,
}: {
  latest: Latest;
  remaining: number;
  animatedRemaining: number;
  nowMs: number;
  forecast: Dashboard["forecast"];
  lowAlert: Dashboard["lowAlert"];
  onOpenSettings: () => void;
}) {
  const reset = latest.resetAt ? new Date(latest.resetAt) : null;
  const resetParts = reset ? shanghaiParts(reset) : null;
  const diffMs = reset ? reset.getTime() - nowMs : null;
  const low = remaining < lowAlert.threshold;
  const barGradient =
    remaining > 40
      ? "linear-gradient(90deg, #64d2ff, #0a84ff)"
      : remaining >= 30
        ? "linear-gradient(90deg, #ffd60a, #ff9f0a)"
        : remaining >= 15
          ? "linear-gradient(90deg, #ff9f0a, #ff6a00)"
          : "linear-gradient(90deg, #ff6a00, #ff3b30)";
  const levelText =
    remaining > 40
      ? "充足"
      : remaining >= 30
        ? "适中"
        : remaining >= 15
          ? "偏紧"
          : "告急";

  const forecastText =
    forecast.status === "pending-reset"
      ? "已到重置时间，确认中。"
      : forecast.status === "enough"
        ? `按 ${forecast.sampleDays} 个完整日日均 ${fmtPct(forecast.avgDaily ?? 0)} 个百分点估算，够用到重置。`
        : forecast.status === "risk"
          ? `按 ${forecast.sampleDays} 个完整日日均 ${fmtPct(forecast.avgDaily ?? 0)} 个百分点估算，可能提前用完。`
          : forecast.status === "insufficient"
            ? `完整记录不足 3 天（现 ${forecast.sampleDays} 天），暂不预测。`
            : null;

  return (
    <Card delay={0} className="!p-5 sm:!p-6">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-[15px] font-medium whitespace-nowrap text-[var(--dim)]">
          本周剩余 · {latest.isFree ? "免费额度" : latest.planLabel}
        </p>
        <button
          type="button"
          aria-label="提醒设置"
          onClick={onOpenSettings}
          className="glass-btn flex h-9 w-9 items-center justify-center rounded-full"
        >
          {lowAlert.alertedThisCycle ? (
            <BellRing size={16} aria-hidden />
          ) : (
            <Bell size={16} aria-hidden />
          )}
        </button>
      </div>
      <div className="mt-0.5 flex items-baseline gap-3">
        <span className="text-[64px] leading-none font-bold tracking-tight tabular-nums sm:text-[76px]">
          {fmtPct(animatedRemaining)}
          <span className="text-[38px] sm:text-[44px]">%</span>
        </span>
        <span
          className={`text-[15px] font-medium whitespace-nowrap ${
            low ? "text-[#d70015] dark:text-[#ff6961]" : "text-[var(--dim)]"
          }`}
        >
          {levelText}
        </span>
      </div>
      <div
        className="mt-3 h-3 overflow-hidden rounded-full"
        style={{ background: "var(--track)" }}
        role="progressbar"
        aria-label="本周剩余额度"
        aria-valuenow={Math.round(remaining)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className="fill-grow h-full rounded-full"
          style={{ width: `${remaining}%`, background: barGradient }}
        />
      </div>
      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5">
        <span className="min-w-0 flex-1 text-sm leading-relaxed font-medium tabular-nums sm:text-[15px]">
          <span className="whitespace-nowrap">
            {resetParts
              ? `${resetParts.month}月${resetParts.day}日 ${resetParts.hourMin} 重置`
              : "重置时间暂未公布"}
          </span>
          {diffMs != null && diffMs > 0 && (
            <span className="whitespace-nowrap text-[var(--dim)]">
              {" "}
              · {countdownText(diffMs)}
            </span>
          )}
          {diffMs != null && diffMs <= 0 && (
            <span className="whitespace-nowrap text-[var(--dim)]">
              {" "}
              · 正在确认重置
            </span>
          )}
        </span>
        <span className="shrink-0 text-sm font-bold whitespace-nowrap text-[var(--dim)] tabular-nums">
          本周已用 {fmtPct(latest.weeklyUsedPct)}%
        </span>
      </div>
      {forecast.budgetPerHour != null && (
        <p className="mt-2 text-sm text-[var(--dim)] tabular-nums">
          平均每小时可用约{" "}
          <strong className="text-[var(--text)]">
            {forecast.budgetPerHour.toFixed(2)} 个百分点
          </strong>
          （预算）
        </p>
      )}
      {forecastText && (
        <p
          className={`mt-1 text-sm leading-relaxed ${
            forecast.status === "risk"
              ? "font-medium text-[#d70015] dark:text-[#ff6961]"
              : "text-[var(--dim)]"
          }`}
        >
          {forecastText}
        </p>
      )}
      <p className="mt-2 text-[13px] text-[var(--dim)]">
        {lowAlert.alertedThisCycle
          ? `低于 ${lowAlert.threshold}% 本周期已提醒`
          : lowAlert.state === "failed"
            ? "提醒发送失败，下次同步重试"
            : lowAlert.state === "pending"
              ? "提醒待发送"
              : `低于 ${lowAlert.threshold}% 时主聊天提醒一次`}
      </p>
    </Card>
  );
}

/* ---------- 2. 今日已记录消耗 ---------- */

function TodayCard({
  data,
  today,
  nowMs,
  selectedHour,
  onSelectHour,
}: {
  data: Dashboard;
  today: DayStat;
  nowMs: number;
  selectedHour: number | null;
  onSelectHour: (hour: number) => void;
}) {
  const currentHour = shanghaiParts(new Date(nowMs)).hour;
  const hours = data.stats.todayHours;
  const items: BarItem[] = hours.map((value, hour) => ({
    key: String(hour),
    label: hour % 3 === 0 ? String(hour) : "",
    ariaLabel:
      hour > currentHour
        ? `${hour} 点还没到`
        : `${hour} 点到 ${hour} 点 59 分，已记录消耗 ${fmtPct(value)} 个百分点`,
    value,
    color: BLUE,
    recorded: true,
    future: hour > currentHour,
  }));

  const compare = data.stats.yesterdayCompare;
  const compareText = !compare.comparable
    ? "昨日同期暂无数据"
    : (() => {
        const diff = (compare.todaySoFar ?? 0) - (compare.yesterdaySamePeriod ?? 0);
        return diff === 0
          ? `与昨日同期持平（${fmtPct(compare.yesterdaySamePeriod ?? 0)}）`
          : `比昨日同期${diff > 0 ? "多" : "少"} ${fmtPct(Math.abs(diff))}（昨日 ${fmtPct(compare.yesterdaySamePeriod ?? 0)}）`;
      })();

  return (
    <Card delay={70}>
      <h2 className="text-[17px] font-semibold">
        今日已记录消耗
        <span className="ml-2 text-sm font-normal text-[var(--dim)]">
          快照估算 · 占周额度
        </span>
      </h2>
      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-[44px] leading-none font-bold tracking-tight tabular-nums">
          {fmtPct(today.value)}
        </span>
        <span className="text-[15px] text-[var(--dim)]">个百分点</span>
        <span className="text-sm text-[var(--dim)]">{compareText}</span>
      </div>

      <div className="mt-4">
        <BarChart
          items={items}
          selectedKey={selectedHour == null ? null : String(selectedHour)}
          onSelect={(key) => onSelectHour(Number(key))}
          height={132}
        />
      </div>
      <div className="mt-2 min-h-5 text-sm text-[var(--dim)] tabular-nums" role="status">
        {selectedHour != null ? (
          selectedHour > currentHour ? (
            <p>{selectedHour}:00 还没到。</p>
          ) : (
            <p>
              {selectedHour}:00 – {selectedHour}:59 已记录{" "}
              {fmtPct(hours[selectedHour] ?? 0)} 个百分点
              {(hours[selectedHour] ?? 0) === 0 && "（未检测到变化）"}
            </p>
          )
        ) : (
          <p>点任意一小时看该小时用量。</p>
        )}
      </div>

      {today.partialStart && today.firstSnapAt && (
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          今日 {shanghaiParts(today.firstSnapAt).hourMin} 起记录，未含此前用量。
        </p>
      )}
      {today.hourUnallocated !== 0 && (
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)] tabular-nums">
          含时段未分配 {fmtPct(today.hourUnallocated)} 个百分点（缺少中间采样）。
        </p>
      )}
      {today.crossDayGap && (
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          跨日部分未分配，今日为下限。
        </p>
      )}
    </Card>
  );
}

/* ---------- 额外 token 紧凑小栏 ---------- */

function ExtraTokenCard({
  latest,
  data,
  open,
  onToggle,
}: {
  latest: Latest;
  data: Dashboard;
  open: boolean;
  onToggle: () => void;
}) {
  const remaining = latest.extraRemainingTokens;
  const netText = (net: number | null) =>
    net == null
      ? "暂无可比记录"
      : net === 0
        ? "无变化"
        : net > 0
          ? `增加 ${fmtTokens(net)}（原因未知）`
          : `减少 ${fmtTokens(-net)}`;
  return (
    <Card delay={140} className="!p-4 sm:!p-5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label="额外 token，点开看详情"
        className="flex w-full items-center gap-3.5 text-left"
      >
        <span
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[14px] text-white shadow-md"
          style={{ background: "linear-gradient(145deg, #ffb340, #ff6a00)" }}
          aria-hidden
        >
          <Gift size={24} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[16px] font-semibold">额外 token</span>
          <span className="block text-sm text-[var(--dim)]">
            点开看净变化
          </span>
        </span>
        <span className="text-[32px] leading-none font-bold tracking-tight whitespace-nowrap tabular-nums">
          {remaining != null ? fmtTokens(remaining) : "—"}
        </span>
      </button>
      {open && (
        <div className="glass-inset mt-3.5 px-4 py-3 text-sm leading-relaxed tabular-nums">
          {remaining != null ? (
            <>
              <p>今日净变化：{netText(data.stats.extraNetToday)}</p>
              <p>近 7 天净变化：{netText(data.stats.extraNet7d)}</p>
            </>
          ) : (
            <p>官方未公布额外 token 余额。</p>
          )}
        </div>
      )}
    </Card>
  );
}

/* ---------- 3. 趋势、累计与历史周期 ---------- */

function TrendCard({
  data,
  range,
  onRange,
  selectedDay,
  onSelectDay,
  cyclesOpen,
  onToggleCycles,
}: {
  data: Dashboard;
  range: 7 | 14 | 30 | "cycle";
  onRange: (r: 7 | 14 | 30 | "cycle") => void;
  selectedDay: string | null;
  onSelectDay: (key: string) => void;
  cyclesOpen: boolean;
  onToggleCycles: () => void;
}) {
  const allDays = data.stats.days;
  const currentCycle = data.stats.cycles.find((c) => c.isCurrent);
  const cycleStartKey = currentCycle
    ? shanghaiParts(currentCycle.firstSeenAt).dateKey
    : null;
  const days =
    range === "cycle"
      ? allDays.filter((d) => cycleStartKey == null || d.dateKey >= cycleStartKey)
      : allDays.slice(-range);
  const items: BarItem[] = days.map((d, i) => {
    const showLabel =
      days.length <= 7
        ? true
        : days.length <= 14
          ? i % 2 === 1 || i === days.length - 1
          : i % 5 === 4 || i === days.length - 1;
    return {
      key: d.dateKey,
      label: !showLabel ? "" : d.isToday ? "今天" : dateKeyLabel(d.dateKey),
      ariaLabel: d.recorded
        ? `${dateKeyLabel(d.dateKey)} 已记录消耗 ${fmtPct(d.value)} 个百分点${d.complete ? "，完整记录日" : ""}`
        : `${dateKeyLabel(d.dateKey)} 暂无记录`,
      value: d.value,
      color: BLUE,
      recorded: d.recorded,
      outline: d.isToday,
    };
  });
  const avg = data.stats.completeDayAverage;
  const showAverage = avg != null && avg.sampleDays >= 1;
  const selected = selectedDay
    ? days.find((d) => d.dateKey === selectedDay)
    : undefined;
  const detail = selected ?? days[days.length - 1];
  const firstLabel = data.firstTakenAt ? timeLabel(data.firstTakenAt) : "—";
  const recordedCount = days.filter((d) => d.recorded).length;

  return (
    <Card delay={210}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[17px] font-semibold">用量趋势</h2>
        <div
          className="relative flex rounded-full p-1"
          style={{ background: "var(--track)" }}
          role="group"
          aria-label="趋势范围"
        >
          {(
            [
              { key: 7, label: "7天" },
              { key: 14, label: "14天" },
              { key: 30, label: "30天" },
              { key: "cycle", label: "本周期" },
            ] as const
          ).map((opt) => (
            <button
              key={String(opt.key)}
              type="button"
              aria-pressed={range === opt.key}
              onClick={() => onRange(opt.key)}
              className={`rounded-full px-3 py-1.5 text-sm whitespace-nowrap tabular-nums transition-all ${
                range === opt.key
                  ? "bg-[var(--surface)] font-semibold shadow-sm"
                  : "text-[var(--dim)]"
              }`}
              style={{ minHeight: 0 }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <p className="mt-3 text-[13px] text-[var(--dim)] tabular-nums">
        {showAverage
          ? `虚线为日均 ${fmtPct(avg.average)} 个百分点（${avg.sampleDays}/${avg.windowDays} 天完整）`
          : "暂无完整日，无日均线"}
        {`；${recordedCount} 天有记录，今天带描边。`}
      </p>
      <div className="mt-2">
        <BarChart
          items={items}
          selectedKey={selectedDay}
          onSelect={onSelectDay}
          average={showAverage ? avg.average : undefined}
          height={160}
        />
      </div>

      {detail && (
        <p className="mt-3 text-[15px] tabular-nums" role="status">
          <strong>
            {detail.isToday ? "今天" : dateKeyLabel(detail.dateKey)}
          </strong>{" "}
          {detail.recorded ? (
            <>
              已记录 <strong>{fmtPct(detail.value)}</strong> 个百分点
              {detail.complete
                ? "（完整）"
                : detail.isToday
                  ? "（进行中）"
                  : "（不完整，下限）"}
              {detail.hourUnallocated !== 0 &&
                `，含未分配 ${fmtPct(detail.hourUnallocated)}`}
            </>
          ) : (
            <span className="text-[var(--dim)]">暂无记录</span>
          )}
        </p>
      )}
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        点任意一天查看；柱高为当日消耗（快照估算）。
      </p>

      <div className="glass-inset mt-4 p-4">
        <p className="text-sm text-[var(--dim)]">记录以来累计</p>
        <p className="mt-1.5 text-[32px] leading-none font-bold tracking-tight tabular-nums">
          {fmtPct(data.stats.cumulativeObserved)}
          <span className="ml-1 text-[16px] font-medium text-[var(--dim)]">
            个百分点
          </span>
        </p>
        <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--dim)] tabular-nums">
          自 {firstLabel} 起累加，可超过 100
          {data.stats.crossDayUnallocated !== 0 &&
            `；含跨日未分配 ${fmtPct(data.stats.crossDayUnallocated)}`}
          {data.stats.correctionTotal !== 0 &&
            `；含官方修正 ${fmtPct(data.stats.correctionTotal)}`}
          {data.stats.gapCount > 0 &&
            `；${data.stats.gapCount} 段采样缺口超 3 小时`}
          。百分点合计，不等值于 token。
        </p>
      </div>

      <button
        type="button"
        onClick={onToggleCycles}
        aria-expanded={cyclesOpen}
        className="glass-inset mt-3 flex w-full items-center gap-2 px-4 py-3.5 text-left text-[15px] font-medium"
      >
        <span className="flex-1">
          历史周期
          <span className="ml-2 text-sm font-normal text-[var(--dim)]">
            共 {data.stats.cycles.length} 个周期
          </span>
        </span>
        <ChevronRight
          size={17}
          aria-hidden
          className="shrink-0 text-[var(--dim)] transition-transform"
          style={{ transform: cyclesOpen ? "rotate(90deg)" : undefined }}
        />
      </button>
      {cyclesOpen && (
        <div className="mt-1">
          {data.stats.cycles.map((cycle, i) => (
            <div
              key={`${cycle.resetAt ?? "unknown"}-${i}`}
              className="border-t border-[var(--border)] py-3 first:border-t-0"
            >
              <p className="text-[15px] font-medium tabular-nums">
                {cycle.isCurrent ? "本周期" : "历史周期"}
                {cycle.resetAt
                  ? ` · ${timeLabel(cycle.resetAt)} 重置`
                  : " · 重置时间未知"}
              </p>
              <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)] tabular-nums">
                末次已用 {fmtPct(cycle.lastUsed)}%、剩余{" "}
                {fmtPct(cycle.lastRemaining)}%；净变化{" "}
                {fmtPct(cycle.observedNet)} 个百分点
                {cycle.exhaustedObserved
                  ? "；已耗尽"
                  : cycle.isCurrent
                    ? ""
                    : cycle.tailObserved
                      ? "；尾段基本已观测"
                      : "；尾段未观测"}
                {cycle.extraChange != null &&
                  cycle.extraChange !== 0 &&
                  `；额外 token ${cycle.extraChange > 0 ? "+" : "−"}${fmtTokens(Math.abs(cycle.extraChange))}`}
                。
              </p>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

/* ---------- 4. 工作区存储 ---------- */

type Cloud = NonNullable<Dashboard["cloud"]>;
type LargeFiles = Dashboard["largeFiles"];

function fileCategoryColor(path: string): string {
  if (path.includes("/ts-spaces/")) return BLUE;
  if (
    path.includes("/imagine_media/") ||
    path.includes("/stickers/") ||
    path.includes("/avatars/")
  )
    return ORANGE;
  if (path.includes("/user/") || path.includes("/your_files/")) return CYAN;
  return GREY;
}

function CloudCard({
  cloud,
  exactOpen,
  onToggleExact,
  largeFiles,
  filesOpen,
  onToggleFiles,
  showAllFiles,
  onToggleShowAll,
  scanning,
  onRescan,
}: {
  cloud: Cloud | null;
  exactOpen: boolean;
  onToggleExact: () => void;
  largeFiles: LargeFiles;
  filesOpen: boolean;
  onToggleFiles: () => void;
  showAllFiles: boolean;
  onToggleShowAll: () => void;
  scanning: boolean;
  onRescan: () => void;
}) {
  if (!cloud) {
    return (
      <Card delay={280}>
        <div className="flex items-center gap-2">
          <Cloud size={19} className="text-[var(--dim)]" aria-hidden />
          <h2 className="text-[17px] font-semibold">工作区存储</h2>
        </div>
        <p className="mt-3 text-[15px] leading-relaxed text-[var(--dim)]">
          正在实测，约一两分钟后显示。
        </p>
      </Card>
    );
  }
  const avail = fmtBytes(cloud.diskAvailBytes);
  const cats = [
    { name: "Spaces 应用", color: BLUE, bytes: cloud.catSpacesBytes },
    { name: "生成媒体", color: ORANGE, bytes: cloud.catMediaBytes },
    { name: "用户文件", color: CYAN, bytes: cloud.catUserFilesBytes },
    { name: "对话、记忆与其他", color: GREY, bytes: cloud.catOtherBytes },
  ];
  const workspace = Math.max(1, cloud.workspaceBytes);
  const diskUsedPct =
    cloud.diskTotalBytes > 0
      ? (cloud.diskUsedBytes / cloud.diskTotalBytes) * 100
      : 0;
  // Reserved blocks = total free (bfree) - user-available (bavail).
  // Pre-V2.0 rows lack bfree, but used was defined as total - bfree,
  // so the reserve is still derivable exactly.
  const reservedBytes =
    cloud.diskFreeBytes != null
      ? Math.max(0, cloud.diskFreeBytes - cloud.diskAvailBytes)
      : Math.max(
          0,
          cloud.diskTotalBytes - cloud.diskUsedBytes - cloud.diskAvailBytes,
        );
  const nonWorkspaceBytes = Math.max(
    0,
    cloud.diskUsedBytes - cloud.workspaceBytes,
  );

  return (
    <Card delay={280}>
      <div className="flex items-center gap-2">
        <Cloud size={19} className="text-[var(--dim)]" aria-hidden />
        <h2 className="text-[17px] font-semibold">工作区存储</h2>
      </div>
      <div className="mt-2 flex items-baseline gap-3">
        <span className="text-[52px] leading-none font-bold tracking-tight tabular-nums sm:text-[60px]">
          {avail.value}
          <span className="ml-1.5 text-[28px]">{avail.unit}</span>
        </span>
        <span className="text-[15px] text-[var(--dim)]">磁盘还可用</span>
      </div>
      <p className="mt-1.5 text-[15px] text-[var(--dim)] tabular-nums">
        磁盘已用 {bytesText(cloud.diskUsedBytes)} / 共{" "}
        {bytesText(cloud.diskTotalBytes)}（使用率{" "}
        <span className="font-bold text-[var(--text)]">
          {diskUsedPct.toFixed(1)}%
        </span>
        ）
      </p>
      <button
        type="button"
        onClick={onToggleExact}
        aria-expanded={exactOpen}
        className="mt-1 text-sm text-[var(--dim)] underline decoration-dotted underline-offset-4"
        style={{ minHeight: 0 }}
      >
        精确字节数
      </button>
      {exactOpen && (
        <div className="glass-inset mt-2.5 px-4 py-2">
          <dl>
            <ExactRow
              label="总容量"
              value={cloud.diskTotalBytes.toLocaleString("zh-CN")}
              unit="字节"
            />
            <ExactRow
              label="已用"
              value={cloud.diskUsedBytes.toLocaleString("zh-CN")}
              unit="字节"
            />
            <ExactRow
              label="当前用户可用"
              value={cloud.diskAvailBytes.toLocaleString("zh-CN")}
              unit="字节"
            />
            <ExactRow
              label="文件系统保留"
              value={`约 ${bytesText(reservedBytes)}`}
            />
            <ExactRow
              label="工作区文件"
              value={cloud.workspaceBytes.toLocaleString("zh-CN")}
              unit="字节"
            />
            <ExactRow
              label="系统占用"
              value={`约 ${bytesText(nonWorkspaceBytes)}`}
            />
          </dl>
          <div className="border-t border-[var(--border)] py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
            <p>文件系统保留不可释放。</p>
            <p>系统占用是已用减去工作区文件后的其余部分。</p>
          </div>
        </div>
      )}

      <p className="mt-4 text-sm font-medium text-[var(--dim)]">
        文件构成（共 {bytesText(cloud.workspaceBytes)}）
      </p>
      <div
        className="mt-2 flex h-3 overflow-hidden rounded-full"
        style={{ background: "var(--track)" }}
        role="img"
        aria-label="工作区文件构成"
      >
        {cats.map((cat) =>
          cat.bytes > 0 ? (
            <div
              key={cat.name}
              className="fill-grow h-full"
              style={{
                width: `${(cat.bytes / workspace) * 100}%`,
                background: cat.color,
                minWidth: 3,
              }}
            />
          ) : null,
        )}
      </div>

      <div className="mt-2">
        {cats.map((cat) => (
          <CategoryRow
            key={cat.name}
            color={cat.color}
            name={cat.name}
            value={`${bytesText(cat.bytes)} · ${((cat.bytes / workspace) * 100).toFixed(1)}%`}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={onToggleFiles}
        aria-expanded={filesOpen}
        className="glass-inset mt-4 flex w-full items-center gap-2 px-4 py-3.5 text-left text-[15px] font-medium"
      >
        <span className="flex-1">
          大文件清单
          <span className="ml-2 text-sm font-normal text-[var(--dim)]">
            看哪几个文件占得最多
          </span>
        </span>
        <ChevronRight
          size={17}
          aria-hidden
          className="shrink-0 text-[var(--dim)] transition-transform"
          style={{ transform: filesOpen ? "rotate(90deg)" : undefined }}
        />
      </button>
      {filesOpen && (
        <LargeFilesList
          largeFiles={largeFiles}
          workspaceBytes={cloud.workspaceBytes}
          showAll={showAllFiles}
          onToggleShowAll={onToggleShowAll}
          scanning={scanning}
          onRescan={onRescan}
        />
      )}
    </Card>
  );
}

function LargeFilesList({
  largeFiles,
  workspaceBytes,
  showAll,
  onToggleShowAll,
  scanning,
  onRescan,
}: {
  largeFiles: LargeFiles;
  workspaceBytes: number;
  showAll: boolean;
  onToggleShowAll: () => void;
  scanning: boolean;
  onRescan: () => void;
}) {
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  if (!largeFiles) {
    return (
      <p className="mt-3 px-1 text-sm leading-relaxed text-[var(--dim)]" role="status">
        正在扫描，约一两分钟后显示。
      </p>
    );
  }
  const files = largeFiles.files;
  const shown = showAll ? files : files.slice(0, 5);
  const maxBytes = Math.max(1, files[0]?.bytes ?? 1);
  const totalShown = shown.reduce((sum, f) => sum + f.bytes, 0);
  const sizeCounts = new Map<number, number>();
  for (const f of files) sizeCounts.set(f.bytes, (sizeCounts.get(f.bytes) ?? 0) + 1);

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      setTimeout(() => setCopiedPath(null), 1600);
    } catch {
      setExpandedPath(path);
    }
  };

  return (
    <div className="mt-2">
      {files.length === 0 ? (
        <p className="px-1 py-2 text-sm text-[var(--dim)]">
          没扫到大文件。
        </p>
      ) : (
        <ol>
          {shown.map((file, i) => {
            const name = file.path.split("/").pop() ?? file.path;
            const dir = file.path.slice(0, file.path.length - name.length);
            const dupCandidate = (sizeCounts.get(file.bytes) ?? 0) > 1;
            const expanded = expandedPath === file.path;
            return (
              <li
                key={`${file.path}-${i}`}
                className="border-t border-[var(--border)] py-2.5 first:border-t-0"
              >
                <div className="flex items-baseline gap-2.5">
                  <span className="w-6 shrink-0 text-right text-[13px] text-[var(--dim)] tabular-nums">
                    {i + 1}
                  </span>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`查看完整路径 ${name}`}
                    onClick={() => setExpandedPath(expanded ? null : file.path)}
                    className="min-w-0 flex-1 truncate text-left text-[15px] font-medium"
                    style={{ minHeight: 0 }}
                  >
                    {name}
                  </button>
                  <span className="shrink-0 text-[15px] font-semibold tabular-nums">
                    {bytesText(file.bytes)}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-2.5 pl-[34px]">
                  <span
                    className="h-1 shrink-0 rounded-full"
                    style={{
                      width: `${Math.max(2, (file.bytes / maxBytes) * 72)}px`,
                      background: fileCategoryColor(file.path),
                    }}
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--dim)]">
                    {dir}
                    {workspaceBytes > 0 &&
                      ` · 占工作区 ${((file.bytes / workspaceBytes) * 100).toFixed(1)}%`}
                    {dupCandidate && " · 疑似重复"}
                  </span>
                  <button
                    type="button"
                    aria-label={`复制路径 ${name}`}
                    onClick={() => void copyPath(file.path)}
                    className="flex shrink-0 items-center gap-1 text-[12px] font-medium text-[var(--accent)]"
                    style={{ minHeight: 0 }}
                  >
                    <Copy size={12} aria-hidden />
                    {copiedPath === file.path ? "已复制" : "复制"}
                  </button>
                </div>
                {expanded && (
                  <p className="mt-1 pl-[34px] text-[12px] break-all text-[var(--dim)]">
                    {file.path}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {files.length > 5 && (
        <button
          type="button"
          onClick={onToggleShowAll}
          aria-expanded={showAll}
          className="mt-1 text-sm font-medium text-[var(--accent)]"
          style={{ minHeight: 0 }}
        >
          {showAll ? "收起，只看前 5 个" : `查看全部 ${files.length} 个`}
        </button>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-[var(--dim)] tabular-nums">
        <span>
          {timeLabel(largeFiles.takenAt)} 扫描 · 前 {shown.length} 个共{" "}
          {bytesText(totalShown)} · 不含依赖目录 · 不自动删除
        </span>
        <button
          type="button"
          onClick={onRescan}
          disabled={scanning}
          className="flex items-center gap-1 font-medium text-[var(--accent)] disabled:opacity-50"
          style={{ minHeight: 0 }}
        >
          <RefreshCw size={13} className={scanning ? "spinning" : ""} aria-hidden />
          {scanning ? "扫描中…" : "重新扫描"}
        </button>
      </div>
    </div>
  );
}

/* ---------- 页脚折叠：付费加强包 + 数据说明 ---------- */

function FoldFooter({
  title,
  open,
  onToggle,
  delay,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  delay: number;
  children: ReactNode;
}) {
  return (
    <div className="glass card-in" style={{ animationDelay: `${delay}ms` }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-5 py-4 text-left text-[15px] text-[var(--dim)]"
      >
        <span className="flex-1">{title}</span>
        <ChevronRight
          size={17}
          aria-hidden
          className="transition-transform"
          style={{ transform: open ? "rotate(90deg)" : undefined }}
        />
      </button>
      {open && <div className="px-5 pb-5">{children}</div>}
    </div>
  );
}

function PaidFooter({
  latest,
  open,
  onToggle,
}: {
  latest: Latest;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <FoldFooter
      title={`付费加强包 · ${latest.isFree ? "未开通" : latest.planLabel}`}
      open={open}
      onToggle={onToggle}
      delay={350}
    >
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        {latest.isFree
          ? "免费版，未开通。周额度用完后先扣额外 token。"
          : `当前套餐 ${latest.planLabel}，付费额度计入周用量。`}
      </p>
    </FoldFooter>
  );
}

function AboutFooter({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <FoldFooter title="数据说明" open={open} onToggle={onToggle} delay={400}>
      <div className="text-sm leading-relaxed text-[var(--dim)]">
        <p>
          官方只公布周已用%、重置时间和额外 token
          余额；今日/趋势为快照差值估算（百分点），不换算 token。
        </p>
        <div className="mt-2">
          <CategoryRow color={BLUE} name="对话" value="—" />
          <CategoryRow color={ORANGE} name="Space 构建" value="—" />
          <CategoryRow color={CYAN} name="后台自动" value="—" />
          <CategoryRow color={GREY} name="其他" value="—" />
          <CategoryRow color={ORANGE} name="生图 / 生视频" value="—" />
        </div>
        <p className="mt-2">
          以上分类官方未公布，显示「—」。
        </p>
        <p className="mt-2">
          每小时自动同步，23:59 / 00:01 加采；打开/刷新也会同步。低额度提醒每周期一次，无送达回执。
        </p>
      </div>
    </FoldFooter>
  );
}

/* ---------- 设置（外观 + 提醒） ---------- */

function SettingsSheet({
  settings,
  onChange,
  onClose,
  tick,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  onClose: () => void;
  tick: (freq?: number, delay?: number) => void;
}) {
  const hourOptions = Array.from({ length: 24 }, (_, h) => h);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 backdrop-blur-[2px] sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={onClose}
    >
      <div
        className="glass sheet-in mb-safe-offset-4 max-h-[86vh] w-[calc(100%-2rem)] max-w-[440px] overflow-y-auto p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-[17px] font-semibold">设置</h2>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={onClose}
            className="glass-btn flex h-9 w-9 items-center justify-center rounded-full"
          >
            <X size={17} aria-hidden />
          </button>
        </div>

        <h3 className="mt-5 text-sm font-semibold text-[var(--dim)]">外观</h3>
        <div className="mt-3">
          <div className="flex items-baseline justify-between">
            <label htmlFor="glass-opacity" className="text-[15px] font-medium">
              玻璃不透明度
            </label>
            <span className="text-sm text-[var(--dim)] tabular-nums">
              {Math.round(settings.opacity)}%
            </span>
          </div>
          <input
            id="glass-opacity"
            aria-label="玻璃不透明度"
            type="range"
            className="ios-range"
            min={15}
            max={95}
            step={1}
            value={settings.opacity}
            onChange={(e) =>
              onChange({ ...settings, opacity: Number(e.target.value) })
            }
          />
          <p className="text-[13px] text-[var(--dim)]">
            默认 50%，越大越实。
          </p>
        </div>

        <div className="mt-4">
          <div className="flex items-baseline justify-between">
            <label htmlFor="glass-blur" className="text-[15px] font-medium">
              背景模糊
            </label>
            <span className="text-sm text-[var(--dim)] tabular-nums">
              {Math.round(settings.blur)}px
            </span>
          </div>
          <input
            id="glass-blur"
            aria-label="背景模糊"
            type="range"
            className="ios-range"
            min={0}
            max={40}
            step={1}
            value={settings.blur}
            onChange={(e) =>
              onChange({ ...settings, blur: Number(e.target.value) })
            }
          />
        </div>

        <div className="mt-4 flex items-center justify-between border-t border-[var(--border)] pt-4">
          <span className="flex items-center gap-2 text-[15px] font-medium">
            {settings.sound ? (
              <Volume2 size={18} aria-hidden />
            ) : (
              <VolumeX size={18} aria-hidden />
            )}
            轻音效
          </span>
          <Switch
            checked={settings.sound}
            label="轻音效开关"
            onToggle={() => {
              const next = { ...settings, sound: !settings.sound };
              onChange(next);
              if (next.sound) tick(1046);
            }}
          />
        </div>
        <button
          type="button"
          onClick={() =>
            onChange({
              ...settings,
              opacity: DEFAULT_SETTINGS.opacity,
              blur: DEFAULT_SETTINGS.blur,
            })
          }
          className="mt-3 text-sm font-medium text-[var(--accent)]"
          style={{ minHeight: 0 }}
        >
          恢复默认外观（50% 不透明度 · 18px 模糊）
        </button>

        <h3 className="mt-6 border-t border-[var(--border)] pt-4 text-sm font-semibold text-[var(--dim)]">
          提醒
        </h3>
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-[15px] font-medium">低额度提醒阈值</span>
          <div
            className="flex rounded-full p-1"
            style={{ background: "var(--track)" }}
            role="group"
            aria-label="低额度提醒阈值"
          >
            {[5, 15, 30].map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={settings.alertThreshold === t}
                onClick={() => onChange({ ...settings, alertThreshold: t })}
                className={`rounded-full px-3 py-1.5 text-sm tabular-nums ${
                  settings.alertThreshold === t
                    ? "bg-[var(--surface)] font-semibold shadow-sm"
                    : "text-[var(--dim)]"
                }`}
                style={{ minHeight: 0 }}
              >
                {t}%
              </button>
            ))}
          </div>
        </div>
        <p className="mt-1 text-[13px] text-[var(--dim)]">
          剩余低于该值时提醒一次（等于不触发）。
        </p>

        <div className="mt-4 flex items-center justify-between">
          <span className="text-[15px] font-medium">重置完成提醒</span>
          <Switch
            checked={settings.resetAlert}
            label="重置完成提醒开关"
            onToggle={() =>
              onChange({ ...settings, resetAlert: !settings.resetAlert })
            }
          />
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-[15px] font-medium">异常回落提醒</span>
          <Switch
            checked={settings.anomalyAlert}
            label="异常回落提醒开关"
            onToggle={() =>
              onChange({ ...settings, anomalyAlert: !settings.anomalyAlert })
            }
          />
        </div>

        <div className="mt-4 flex items-center justify-between gap-3">
          <span className="text-[15px] font-medium">免打扰</span>
          <div className="flex items-center gap-2 text-sm">
            <label className="sr-only" htmlFor="quiet-start">
              免打扰开始小时
            </label>
            <select
              id="quiet-start"
              aria-label="免打扰开始小时"
              className="glass-inset px-2 py-1.5 tabular-nums"
              value={settings.quietStart ?? ""}
              onChange={(e) =>
                onChange({
                  ...settings,
                  quietStart:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            >
              <option value="">关</option>
              {hourOptions.map((h) => (
                <option key={h} value={h}>
                  {h}:00
                </option>
              ))}
            </select>
            <span className="text-[var(--dim)]">至</span>
            <label className="sr-only" htmlFor="quiet-end">
              免打扰结束小时
            </label>
            <select
              id="quiet-end"
              aria-label="免打扰结束小时"
              className="glass-inset px-2 py-1.5 tabular-nums"
              value={settings.quietEnd ?? ""}
              onChange={(e) =>
                onChange({
                  ...settings,
                  quietEnd:
                    e.target.value === "" ? null : Number(e.target.value),
                })
              }
            >
              <option value="">关</option>
              {hourOptions.map((h) => (
                <option key={h} value={h}>
                  {h}:00
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="mt-1 text-[13px] text-[var(--dim)]">
          免打扰期间提醒延后；若已重置则取消。
        </p>
      </div>
    </div>
  );
}
