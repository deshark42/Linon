import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings, type Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lookup, type AnySetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { defaultConfig, type ViewConfig } from "@linon/core/view";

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

/**
 * One per extension instance. Native compaction is disabled only while this
 * session admits `ctx_note`, and only overrides this instance wrote are
 * restored; an inherited or already-disabled value is left alone.
 */
export class NativeCompactionPolicy {
  readonly #pi: ExtensionAPI;
  readonly #applied = new Map<string, { setting: AnySetting; previous: unknown }>();
  readonly #missing = new Set<string>();
  #scope: Settings | undefined;
  #warnedFallback = false;

  constructor(pi: ExtensionAPI) {
    this.#pi = pi;
  }

  apply(cwd?: string): void {
    try {
      const scoped = (() => {
        try {
          return findScopedSettings(cwd);
        } catch (error) {
          this.#pi.logger.warn(`memory: scoped settings unavailable: ${String(error)}`);
          return undefined;
        }
      })();
      if (scoped === undefined && !this.#warnedFallback) {
        this.#warnedFallback = true;
        this.#pi.logger.warn("memory: no scoped session settings; using global settings fallback");
      }
      // The global proxy is only a host fallback for contexts without a scoped
      // session Settings instance; overrides there still never touch disk.
      const scope = scoped ?? this.#pi.pi.settings;
      if (this.#scope !== undefined && this.#scope !== scope) this.release();
      this.#scope = scope;
      for (const id of NATIVE_COMPACTION_SETTINGS) {
        const setting = lookup(id);
        if (setting === undefined) {
          if (!this.#missing.has(id)) {
            this.#missing.add(id);
            this.#pi.logger.warn(`memory: setting ${id} is not registered`);
          }
          continue;
        }
        const own = scope.ownOverrideValue(setting);
        if (setting.get(scope) === false) {
          // An inherited false, or a later writer's own false, is not ours to
          // restore; same-value writes by another writer are indistinguishable.
          if (own !== false) this.#applied.delete(id);
          continue;
        }
        // Refresh on every actual write: a later writer may have changed the
        // previous value while the setting was still effectively enabled.
        this.#applied.set(id, { setting, previous: own });
        setting.override(scope, false);
      }
    } catch (error) {
      this.#pi.logger.error(`memory: native compaction settings not applied: ${String(error)}`);
    }
  }

  release(): void {
    const scope = this.#scope;
    this.#scope = undefined;
    if (scope === undefined) {
      this.#applied.clear();
      return;
    }
    for (const { setting, previous } of this.#applied.values()) {
      try {
        // A later writer owns the setting now; leave its value untouched.
        if (scope.ownOverrideValue(setting) !== false) continue;
        setting.override(scope, previous);
      } catch (error) {
        this.#pi.logger.error(`memory: native compaction setting not restored: ${String(error)}`);
      }
    }
    this.#applied.clear();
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
    fileOperations: readInteger(
      env.OMP_CONTEXT_FILE_OPERATIONS,
      defaultConfig.fileOperations,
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
