import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isAgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { ompPrompts } from "./prompts.ts";
import { contextStatistics } from "./statistics.ts";

const COMMAND = "/ctx-stats";

/**
 * Register the user-only `/ctx-stats` command. The composer key handler is
 * needed because a focused subagent's slash commands bypass the extension
 * command and `input` dispatch. It belongs to the main TUI; a subagent's
 * extension runner has no UI and must not install it.
 */
export function registerStats(pi: ExtensionAPI): void {
  let mainCtx: ExtensionContext | undefined;
  let uninstallInput: (() => void) | undefined;
  // `undefined` means the view is unknown; `null` means the main session.
  let focusedAgentId: string | null | undefined;
  let focusedSessionId: string | undefined;
  const pendingApprovals = new Set<string>();

  const adoptMain = (ctx: ExtensionContext, resetFocus: boolean): boolean => {
    if (ctx.agent.kind !== "main" || ctx.mode !== "tui" || !ctx.hasUI) return false;
    mainCtx = ctx;
    if (resetFocus) {
      focusedAgentId = null;
      focusedSessionId = undefined;
      pendingApprovals.clear();
    }
    return true;
  };

  const branch = (): readonly SessionEntry[] | undefined => {
    if (focusedAgentId === undefined || mainCtx === undefined) return undefined;
    if (focusedAgentId === null) return mainCtx.sessionManager.getBranch();
    const session = AgentRegistry.global().get(focusedAgentId)?.session;
    if (!session || !isAgentViewSession(session)) return undefined;
    if (focusedSessionId !== undefined && session.sessionManager.getSessionId() !== focusedSessionId) {
      return undefined;
    }
    return session.sessionManager.getBranch();
  };

  pi.on("agent_view_changed", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    focusedAgentId = event.agentId ?? null;
    focusedSessionId = event.agentId === undefined ? undefined : event.sessionId;
  });

  pi.on("tool_approval_requested", event => {
    pendingApprovals.add(event.approvalId);
  });
  pi.on("tool_approval_resolved", event => {
    pendingApprovals.delete(event.approvalId);
  });

  pi.on("session_start", (_event, ctx) => {
    if (!adoptMain(ctx, true)) return;
    uninstallInput?.();
    const composer = ctx.ui.composer;
    if (!composer) return;
    // The composer handler runs only while the composer owns the keyboard, so
    // approval dialogs and overlays that take focus keep their Enter. An ask
    // dialog that keeps the composer focused because it already has a draft is
    // indistinguishable through the public SDK surface.
    uninstallInput = composer.addKeyHandler(key => {
      if (key.kind !== "press" || key.id !== "enter" || pendingApprovals.size > 0) return false;
      if (ctx.ui.getEditorText() !== COMMAND) return false;
      ctx.ui.setEditorText("");
      const entries = branch();
      if (entries === undefined) {
        ctx.ui.notify(ompPrompts.statsUnavailable, "warning");
      } else {
        const { tokens, hitRate } = contextStatistics(entries);
        ctx.ui.notify(ompPrompts.stats(tokens, hitRate), "info");
      }
      return true;
    });
  });

  pi.on("session_switch", (_event, ctx) => {
    adoptMain(ctx, true);
  });
  pi.on("session_branch", (_event, ctx) => {
    adoptMain(ctx, false);
  });

  pi.on("session_shutdown", () => {
    uninstallInput?.();
    uninstallInput = undefined;
    mainCtx = undefined;
    focusedAgentId = undefined;
    focusedSessionId = undefined;
    pendingApprovals.clear();
  });
}
