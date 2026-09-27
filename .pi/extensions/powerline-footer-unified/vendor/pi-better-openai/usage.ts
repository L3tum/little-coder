// Vendored from node_modules/pi-better-openai/src/usage.ts (2026-09-27).
// Part of the powerline-footer-unified vendor chain (paths.ts, codex-auth.ts,
// usage.ts) — the extension must not import node_modules source internals
// directly (they shift on any pi-better-openai update). Re-sync this copy
// from upstream when updating; usage.test.ts guards the parse behavior.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCodexCredentials } from "./codex-auth.ts";
export { AUTH_FILE, readCodexAuth } from "./codex-auth.ts";

export type UsageWindow = {
  used_percent?: number | null;
  reset_after_seconds?: number | null;
  reset_at?: number | null;
};

export type RateLimitBucket = {
  allowed?: boolean;
  limit_reached?: boolean;
  primary_window?: UsageWindow | null;
  secondary_window?: UsageWindow | null;
};

export type CodexUsageResponse = {
  rate_limit?: RateLimitBucket | null;
  additional_rate_limits?: Record<string, unknown> | unknown[] | null;
};

export type UsageSnapshot = {
  capturedAt: number;
  scope: UsageScope;
  fiveHourLeftPercent: number | null;
  sevenDayLeftPercent: number | null;
  fiveHourResetInSeconds: number | null;
  sevenDayResetInSeconds: number | null;
  isLimited: boolean;
};

export type UsageScope = "default" | "spark";

export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const SPARK_MODEL_ID = "gpt-5.3-codex-spark";
const SPARK_LIMIT_NAME = "GPT-5.3-Codex-Spark";
type ResetClockFormatters = {
  time: Intl.DateTimeFormat;
  weekday: Intl.DateTimeFormat;
  date: Intl.DateTimeFormat;
};
const RESET_CLOCK_FORMATTER_CACHE_LIMIT = 4;
const resetClockFormatters = new Map<string, ResetClockFormatters>();

function currentTimeZoneKey(date: Date): string {
  const zoneLabel = /\(([^)]+)\)$/.exec(date.toString())?.[1] ?? "";
  return `${process.env.TZ ?? ""}:${date.getTimezoneOffset()}:${zoneLabel}`;
}

function getResetClockFormatters(now: Date, reset: Date): ResetClockFormatters {
  const timeZoneKey = `${currentTimeZoneKey(now)}:${reset.getTimezoneOffset()}`;
  let formatters = resetClockFormatters.get(timeZoneKey);
  if (!formatters) {
    formatters = {
      time: new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
      }),
      weekday: new Intl.DateTimeFormat(undefined, { weekday: "short" }),
      date: new Intl.DateTimeFormat(undefined, {
        month: "numeric",
        day: "numeric",
      }),
    };
    resetClockFormatters.set(timeZoneKey, formatters);
    while (resetClockFormatters.size > RESET_CLOCK_FORMATTER_CACHE_LIMIT) {
      const oldestKey = resetClockFormatters.keys().next().value;
      if (oldestKey === undefined) break;
      resetClockFormatters.delete(oldestKey);
    }
  }
  return formatters;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function usedToLeftPercent(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return clampPercent(100 - value);
}

export function formatResetCountdown(seconds: number | null): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${secs}s`;
}

function formatResetClock(
  seconds: number | null,
  options?: { includeDate?: boolean },
  now = Date.now(),
): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  const resetDate = new Date(now + seconds * 1000);
  const currentDate = new Date(now);
  const formatters = getResetClockFormatters(currentDate, resetDate);
  const time = formatters.time.format(resetDate);
  if (
    !options?.includeDate &&
    resetDate.toDateString() === currentDate.toDateString()
  )
    return time;
  const weekday = formatters.weekday.format(resetDate);
  if (!options?.includeDate) return `${weekday} ${time}`;
  const date = formatters.date.format(resetDate);
  return `${weekday} ${date} ${time}`;
}

function formatCompactReset(
  label: string,
  seconds: number | null,
  options?: { includeDate?: boolean },
  now = Date.now(),
): string | null {
  const countdown = formatResetCountdown(seconds);
  const clock = formatResetClock(seconds, options, now);
  return countdown && clock ? `${label} ↺ ${countdown} - ${clock}` : null;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === "object" && value !== null && "aborted" in value;
}

export async function requestCodexUsage(
  ctxOrSignal?: ExtensionContext | AbortSignal,
  signal?: AbortSignal,
): Promise<CodexUsageResponse | undefined> {
  const ctx = isAbortSignal(ctxOrSignal) ? undefined : ctxOrSignal;
  const requestSignal = isAbortSignal(ctxOrSignal) ? ctxOrSignal : signal;
  const credentials = await getCodexCredentials(ctx, requestSignal);
  if (!credentials) return undefined;
  const response = await fetch(USAGE_URL, {
    headers: {
      accept: "*/*",
      authorization: `Bearer ${credentials.accessToken}`,
      "chatgpt-account-id": credentials.accountId,
    },
    signal: requestSignal,
  });
  if (!response.ok)
    throw new Error(`Codex usage request failed (${response.status})`);
  return (await response.json()) as CodexUsageResponse;
}

function normalizeRateLimitBucket(value: unknown): RateLimitBucket | null {
  const record = asObject(value);
  if (!record) return null;
  if (!(
    "primary_window" in record ||
    "secondary_window" in record ||
    "limit_reached" in record ||
    "allowed" in record
  ))
    return null;
  return record as RateLimitBucket;
}

function extractSparkRateLimitFromEntry(
  value: unknown,
): RateLimitBucket | null {
  const record = asObject(value);
  if (!record || record.limit_name !== SPARK_LIMIT_NAME) return null;
  return normalizeRateLimitBucket(record.rate_limit);
}

function findSparkRateLimitBucket(
  data: CodexUsageResponse,
): RateLimitBucket | null {
  const additional = data.additional_rate_limits;
  if (Array.isArray(additional)) {
    for (const entry of additional) {
      const bucket = extractSparkRateLimitFromEntry(entry);
      if (bucket) return bucket;
    }
  } else {
    const map = asObject(additional);
    if (map) {
      for (const value of Object.values(map)) {
        const bucket = extractSparkRateLimitFromEntry(value);
        if (bucket) return bucket;
      }
    }
  }
  return null;
}

function getResetSeconds(
  window: UsageWindow | null | undefined,
  now: number,
): number | null {
  if (
    typeof window?.reset_after_seconds === "number" &&
    Number.isFinite(window.reset_after_seconds)
  )
    return window.reset_after_seconds;
  if (typeof window?.reset_at !== "number" || !Number.isFinite(window.reset_at))
    return null;
  const resetAtSeconds =
    window.reset_at > 100_000_000_000
      ? window.reset_at / 1000
      : window.reset_at;
  return Math.max(0, resetAtSeconds - now / 1000);
}

export function usageScopeForModel(modelId: string | undefined): UsageScope {
  return modelId === SPARK_MODEL_ID ? "spark" : "default";
}

export function parseUsageSnapshot(
  data: CodexUsageResponse,
  modelId: string | undefined,
  now = Date.now(),
): UsageSnapshot {
  const scope = usageScopeForModel(modelId);
  const bucket =
    scope === "spark"
      ? (findSparkRateLimitBucket(data) ??
        normalizeRateLimitBucket(data.rate_limit))
      : normalizeRateLimitBucket(data.rate_limit);
  return {
    capturedAt: now,
    scope,
    fiveHourLeftPercent: usedToLeftPercent(
      bucket?.primary_window?.used_percent,
    ),
    sevenDayLeftPercent: usedToLeftPercent(
      bucket?.secondary_window?.used_percent,
    ),
    fiveHourResetInSeconds: getResetSeconds(bucket?.primary_window, now),
    sevenDayResetInSeconds: getResetSeconds(bucket?.secondary_window, now),
    isLimited: bucket?.limit_reached === true || bucket?.allowed === false,
  };
}

export function formatPercent(value: number | null): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Math.round(clampPercent(value))}%`
    : "--";
}

export function formatUsageSnapshot(
  snapshot: UsageSnapshot,
  options: { showResetTimes: boolean },
  now = Date.now(),
): string {
  const fiveHour = formatPercent(snapshot.fiveHourLeftPercent);
  const sevenDay = formatPercent(snapshot.sevenDayLeftPercent);
  const resets = options.showResetTimes
    ? [
        formatCompactReset(
          "5h",
          remainingResetSeconds(
            snapshot.fiveHourResetInSeconds,
            snapshot.capturedAt,
            now,
          ),
          undefined,
          now,
        ),
        formatCompactReset(
          "7d",
          remainingResetSeconds(
            snapshot.sevenDayResetInSeconds,
            snapshot.capturedAt,
            now,
          ),
          { includeDate: true },
          now,
        ),
      ].filter((value): value is string => value !== null)
    : [];
  return `Usage: 5h: ${fiveHour} | 7d: ${sevenDay}${resets.length ? ` | ${resets.join(" | ")}` : ""}`;
}

function remainingResetSeconds(
  seconds: number | null,
  capturedAt: number,
  now: number,
): number | null {
  return seconds === null ? null : seconds - (now - capturedAt) / 1000;
}
