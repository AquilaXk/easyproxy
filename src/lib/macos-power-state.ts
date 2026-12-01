import { execFile } from "node:child_process";

const PMSET_BINARY_PATH = "/usr/bin/pmset";
const PMSET_TIMEOUT_MS = 2_000;
const PMSET_MAX_BUFFER_BYTES = 16 * 1024;
const DEFAULT_POWER_CACHE_TTL_MS = 5_000;

export type MacOSPowerReadinessReason =
  | "non_darwin"
  | "interactive_ready"
  | "dark_wake_missing_capabilities"
  | "capabilities_line_missing"
  | "probe_failed";

export interface MacOSPowerReadiness {
  ready: boolean;
  reason: MacOSPowerReadinessReason;
  cached?: boolean;
}

export interface MacOSPowerStateOptions {
  platform?: NodeJS.Platform;
  readState?: () => Promise<string>;
  now?: number;
  cacheTtlMs?: number;
  skipCache?: boolean;
}

interface ParsedPmsetSystemState {
  hasCapabilitiesLine: boolean;
  capabilities: Set<string>;
  powerState?: number;
}

function readPmsetSystemState(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      PMSET_BINARY_PATH,
      ["-g", "systemstate"],
      {
        encoding: "utf8",
        timeout: PMSET_TIMEOUT_MS,
        maxBuffer: PMSET_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : String(stdout ?? ""));
      },
    );
  });
}

function lexPmsetSystemState(output: string): ParsedPmsetSystemState {
  const bounded = output.length > PMSET_MAX_BUFFER_BYTES
    ? output.slice(0, PMSET_MAX_BUFFER_BYTES)
    : output;

  let hasCapabilitiesLine = false;
  const capabilities = new Set<string>();
  let powerState: number | undefined;

  const lines = bounded.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const lower = line.toLowerCase();

    const powerPrefix = "current power state:";
    if (lower.startsWith(powerPrefix)) {
      const valueText = line.slice(powerPrefix.length).trim();
      if (/^\d{1,3}$/.test(valueText)) {
        powerState = Number(valueText);
      }
      continue;
    }

    const capPrefix = "current system capabilities are:";
    if (lower.startsWith(capPrefix)) {
      hasCapabilitiesLine = true;
      const flagsText = line.slice(capPrefix.length).trim();
      if (flagsText.length > 0) {
        for (const token of flagsText.split(/[\s,]+/)) {
          const normalized = token.trim().toLowerCase();
          if (normalized.length > 0) {
            capabilities.add(normalized);
          }
        }
      }
    }
  }

  return { hasCapabilitiesLine, capabilities, powerState };
}

/**
 * Evaluates Apple `pmset -g systemstate` output to distinguish DarkWake background slices from
 * interactive full/user-wake sessions capable of outbound network OAuth refreshes.
 *
 * Fails open when the capabilities line is absent so custom or unsupported `pmset` output formats
 * do not stall background maintenance.
 */
export function parseMacOSSystemCapabilitiesReady(output: string): MacOSPowerReadiness {
  if (typeof output !== "string") {
    return { ready: true, reason: "capabilities_line_missing" };
  }

  const parsed = lexPmsetSystemState(output);
  if (!parsed.hasCapabilitiesLine) {
    return { ready: true, reason: "capabilities_line_missing" };
  }

  const hasNetwork = parsed.capabilities.has("network");
  const hasGraphics = parsed.capabilities.has("graphics");
  const hasAudio = parsed.capabilities.has("audio");
  const isFullInteractiveState = parsed.powerState === 4;
  const isAudioWakeReady = hasAudio && (parsed.powerState === undefined || parsed.powerState >= 3);

  if (hasNetwork && (hasGraphics || isFullInteractiveState || isAudioWakeReady)) {
    return { ready: true, reason: "interactive_ready" };
  }
  return { ready: false, reason: "dark_wake_missing_capabilities" };
}

export function createMacOSPowerReadyChecker(
  defaultReadState: () => Promise<string> = readPmsetSystemState,
  defaultCacheTtlMs = DEFAULT_POWER_CACHE_TTL_MS,
) {
  let cached: { checkedAt: number; platform: NodeJS.Platform; result: MacOSPowerReadiness } | null = null;
  let inFlight: Promise<MacOSPowerReadiness> | null = null;
  let resetGeneration = 0;

  return {
    async check(options: MacOSPowerStateOptions = {}): Promise<MacOSPowerReadiness> {
      const platform = options.platform ?? process.platform;
      if (platform !== "darwin") {
        return { ready: true, reason: "non_darwin" };
      }

      const now = options.now ?? Date.now();
      const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? defaultCacheTtlMs);
      const customReader = options.readState;
      const canUseCache = !options.skipCache && !customReader && cacheTtlMs > 0;

      if (
        canUseCache
        && cached
        && cached.platform === platform
        && now >= cached.checkedAt
        && now - cached.checkedAt < cacheTtlMs
      ) {
        return { ...cached.result, cached: true };
      }

      if (canUseCache && inFlight) {
        return inFlight;
      }

      const probeGen = resetGeneration;
      const reader = customReader ?? defaultReadState;
      const probePromise = (async (): Promise<MacOSPowerReadiness> => {
        let result: MacOSPowerReadiness;
        try {
          const raw = await reader();
          result = typeof raw === "string"
            ? parseMacOSSystemCapabilitiesReady(raw)
            : { ready: true, reason: "probe_failed" };
        } catch {
          result = { ready: true, reason: "probe_failed" };
        }
        if (!customReader && !options.skipCache && cacheTtlMs > 0 && probeGen === resetGeneration) {
          cached = { checkedAt: options.now ?? Date.now(), platform, result };
        }
        return result;
      })();

      if (!canUseCache) {
        return probePromise;
      }

      inFlight = probePromise;
      try {
        return await probePromise;
      } finally {
        if (inFlight === probePromise) {
          inFlight = null;
        }
      }
    },

    reset(): void {
      resetGeneration += 1;
      cached = null;
      inFlight = null;
    },
  };
}

const defaultChecker = createMacOSPowerReadyChecker();

export async function checkMacOSRefreshReadiness(options?: MacOSPowerStateOptions): Promise<MacOSPowerReadiness> {
  return defaultChecker.check(options);
}

export async function isInteractiveMacOSPowerReady(options?: MacOSPowerStateOptions): Promise<boolean> {
  const readiness = await checkMacOSRefreshReadiness(options);
  return readiness.ready;
}

export function resetMacOSPowerStateCacheForTests(): void {
  defaultChecker.reset();
}
