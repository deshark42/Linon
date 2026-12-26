import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { defaultConfig, type ViewConfig } from "../view.ts";

const NATIVE_COMPACTION_SETTINGS = [
  "compaction.enabled",
  "compaction.idleEnabled",
  "compaction.asyncEnabled",
  "compaction.midTurnEnabled",
  "compaction.supersedeReads",
  "compaction.dropUseless",
  "compaction.remoteStreamingV2Enabled",
  "compaction.experimentalContextManagement",
  "branchSummary.enabled",
] as const;
const MISSING = new Set<string>();
let warnedFallback = false;

export function applySessionSettings(pi: ExtensionAPI, cwd?: string): void {
  try {
    const scoped = (() => {
      try {
        return findScopedSettings(cwd);
      } catch (error) {
        pi.logger.warn(`memory: scoped settings unavailable: ${String(error)}`);
        return undefined;
      }
    })();
    if (scoped === undefined && !warnedFallback) {
      warnedFallback = true;
      pi.logger.warn("memory: no scoped session settings; using global settings fallback");
    }
    // The global proxy is only a host fallback for contexts without a scoped
    // session Settings instance; overrides there still never touch disk.
    const scope = scoped ?? pi.pi.settings;
    for (const id of NATIVE_COMPACTION_SETTINGS) {
      const setting = lookup(id);
      if (setting === undefined) {
        if (!MISSING.has(id)) {
          MISSING.add(id);
          pi.logger.warn(`memory: setting ${id} is not registered`);
        }
        continue;
      }
      if (setting.get(scope) !== false) setting.override(scope, false);
    }
  } catch (error) {
    pi.logger.error(`memory: native compaction settings not applied: ${String(error)}`);
  }
}

const INTEGER = /^\d+$/;
const RATIO = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function readInteger(value: string | undefined, fallback: number, minimum: number): number {
  if (value === undefined || value.length === 0 || !INTEGER.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

function readRatio(value: string | undefined, fallback: number): number {
  if (value === undefined || value.length === 0 || !RATIO.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : fallback;
}

/**
 * Environment overrides for the view policy. Every field falls back on its
 * own: a missing or malformed value never disables the other overrides.
 */
export function readViewConfig(env: Record<string, string | undefined> = process.env): ViewConfig {
  return {
    extraOriginalTokens: readInteger(
      env.OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS,
      defaultConfig.extraOriginalTokens,
      0,
    ),
    retentionHorizon: readInteger(
      env.OMP_CONTEXT_RETENTION_HORIZON,
      defaultConfig.retentionHorizon,
      1,
    ),
    visibleSummaries: readInteger(
      env.OMP_CONTEXT_VISIBLE_SUMMARIES,
      defaultConfig.visibleSummaries,
      1,
    ),
    reminderSteps: readInteger(env.OMP_CONTEXT_REMINDER_STEPS, defaultConfig.reminderSteps, 1),
    thresholdRatio: readRatio(env.OMP_CONTEXT_THRESHOLD_RATIO, defaultConfig.thresholdRatio),
    thresholdTokens: readInteger(
      env.OMP_CONTEXT_THRESHOLD_TOKENS,
      defaultConfig.thresholdTokens,
      1,
    ),
  };
}

const COMMAND = /^\/([A-Za-z][\w-]*)(?=$|[\s:])(.*)$/s;

export function nativeCompactionCommand(text: string): string | undefined {
  const match = COMMAND.exec(text.trimStart());
  if (match === null) return undefined;
  const name = match[1];
  if (name === "compact" || name === "shake") return name;
  if (name !== "handoff") return undefined;
  const args = (match[2] ?? "").replace(/^[:\s]+/, "");
  if (/(?:^|\s)--local(?:$|\s|=)/.test(args)) return undefined;
  return name;
}
