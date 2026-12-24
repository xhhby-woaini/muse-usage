// Host-side measurement for the usage panel. Runs on the user's own Muse
// machine: reads the official subscription/usage brief via the
// `subscription-status` CLI and measures the cloud disk + workspace folders.
// Action code imports only the contract descriptors from `@space/privileged`.
import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const execFileAsync = promisify(execFile);

// The contract argument is copied verbatim into the generated descriptor
// module, so the response schema must be written inline here.
export const contracts = definePrivilegedContracts({
  measureUsage: {
    request: z.object({}),
    response: z.object({
      planLabel: z.string(),
      isFree: z.boolean(),
      weeklyUsedPct: z.number(),
      resetAt: z.string().nullable(),
      extraUsedPct: z.number().nullable(),
      extraRemainingTokens: z.number().nullable(),
      diskTotalBytes: z.number(),
      diskUsedBytes: z.number(),
      diskAvailBytes: z.number(),
      diskFreeBytes: z.number(),
      workspaceBytes: z.number(),
      catSpacesBytes: z.number(),
      catMediaBytes: z.number(),
      catUserFilesBytes: z.number(),
      catOtherBytes: z.number(),
    }),
    timeoutMs: 60_000,
  },
});

type MeasureResult = z.infer<(typeof contracts)["measureUsage"]["response"]>;

const MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};

/**
 * Parse the reset wall-clock from the brief. Note: inside the
 * privileged sandbox the CLI formats the reset in UTC (Dec 24 4:18 PM) while
 * on the host it shows Asia/Shanghai (Dec 25 12:18 AM) for the same instant,
 * both labelled "CST". The sandbox is where this code runs, so parse as UTC;
 * the client renders the instant in Asia/Shanghai.
 */
function parseReset(text: string): string | null {
  const m = text.match(
    /resets?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i,
  );
  if (!m) return null;
  const month = MONTHS[m[1] ?? ""];
  const day = Number(m[2]);
  let hour = Number(m[3]) % 12;
  if ((m[5] ?? "").toUpperCase() === "PM") hour += 12;
  const minute = Number(m[4]);
  if (!month || !day) return null;
  let year = new Date().getUTCFullYear();
  const pad = (n: number) => String(n).padStart(2, "0");
  let iso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00Z`;
  // A reset date far in the past belongs to next year (e.g. read on Dec 31).
  if (Date.parse(iso) < Date.now() - 2 * 24 * 3600 * 1000) {
    year += 1;
    iso = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00Z`;
  }
  return iso;
}

function parseBrief(brief: string) {
  const isFree = /does not have a subscription/i.test(brief);
  const firstLine = brief.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const planLabel = isFree ? "免费版" : firstLine.slice(0, 80) || "订阅版";

  const usageMatch =
    brief.match(/Usage:\s*([\d.]+)%/i) ??
    brief.match(/([\d.]+)%\s+of\s+(?:the\s+)?(?:free\s+)?weekly/i);
  if (!usageMatch) {
    throw new Error("官方用量数据暂时读不到，请稍后再同步。");
  }
  const weeklyUsedPct = Math.min(100, Math.max(0, Number(usageMatch[1])));

  // Extra / invite tokens: "额外的使用额度: 已使用 0%（剩余 N 亿个词元）"
  let extraUsedPct: number | null = null;
  let extraRemainingTokens: number | null = null;
  const extraLine = brief
    .split("\n")
    .find((l) => /额外|extra|bonus|invite/i.test(l));
  if (extraLine) {
    const used = extraLine.match(/(?:已使用|used)\s*([\d.]+)%/i);
    if (used) extraUsedPct = Number(used[1]);
    const zh = extraLine.match(/剩余\s*([\d.,]+)\s*(亿|万)/);
    if (zh) {
      const n = Number((zh[1] ?? "").replace(/,/g, ""));
      extraRemainingTokens = Math.round(n * (zh[2] === "亿" ? 1e8 : 1e4));
    } else {
      const en = extraLine.match(/([\d.,]+)\s*(billion|million)/i);
      if (en) {
        const n = Number((en[1] ?? "").replace(/,/g, ""));
        extraRemainingTokens = Math.round(
          n * ((en[2] ?? "").toLowerCase() === "billion" ? 1e9 : 1e6),
        );
      }
    }
  }

  return {
    planLabel,
    isFree,
    weeklyUsedPct,
    resetAt: parseReset(brief),
    extraUsedPct,
    extraRemainingTokens,
  };
}

/** Byte size of each path via `du -sb`; missing paths count as 0. */
async function duBytes(paths: string[]): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("du", ["-sb", ...paths], {
      timeout: 45_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const byPath = new Map<string, number>();
    for (const line of stdout.split("\n")) {
      const m = line.match(/^(\d+)\s+(.+)$/);
      if (m) byPath.set((m[2] ?? "").trim(), Number(m[1]));
    }
    return paths.map((p) => byPath.get(p) ?? 0);
  } catch {
    return paths.map(() => 0);
  }
}

async function measure(): Promise<MeasureResult> {
  // The privileged sandbox may run with an isolated home; prefer whichever
  // candidate root actually contains the user's workspace.
  const candidates = [...new Set([homedir(), "/home/user"])];
  const workspaceSizes = await duBytes(
    candidates.map((root) => join(root, "workspace")),
  );
  const bestIndex = workspaceSizes.indexOf(Math.max(...workspaceSizes));
  const home = candidates[bestIndex] ?? homedir();
  const workspace = join(home, "workspace");

  const [{ stdout: brief }, sizes] = await Promise.all([
    execFileAsync("/opt/hatch/bin/subscription-status", ["status"], {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, TZ: "UTC" },
    }),
    duBytes([
      workspace,
      join(workspace, "ts-spaces"),
      join(workspace, "imagine_media"),
      join(workspace, "stickers"),
      join(workspace, "avatars"),
      join(workspace, "user"),
      join(workspace, "your_files"),
      join(home, "memory"),
    ]),
  ]);

  const [
    workspaceBytes = 0,
    catSpacesBytes = 0,
    mediaA = 0,
    mediaB = 0,
    mediaC = 0,
    userA = 0,
    userB = 0,
    memoryBytes = 0,
  ] = sizes;
  const catMediaBytes = mediaA + mediaB + mediaC;
  const catUserFilesBytes = userA + userB;
  const catOtherBytes = Math.max(
    0,
    workspaceBytes - catSpacesBytes - catMediaBytes - catUserFilesBytes,
  ) + memoryBytes;

  const fs = statfsSync(home);
  const diskTotalBytes = fs.blocks * fs.bsize;
  const diskAvailBytes = fs.bavail * fs.bsize;
  const diskUsedBytes = Math.max(0, diskTotalBytes - fs.bfree * fs.bsize);

  return {
    ...parseBrief(brief),
    diskTotalBytes,
    diskUsedBytes,
    diskAvailBytes,
    diskFreeBytes: fs.bfree * fs.bsize,
    workspaceBytes: workspaceBytes + memoryBytes,
    catSpacesBytes,
    catMediaBytes,
    catUserFilesBytes,
    catOtherBytes,
  };
}

export const handlers = definePrivilegedHandlers(contracts, {
  measureUsage: async () => measure(),
});
