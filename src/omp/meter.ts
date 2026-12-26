import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
  AgentSession,
  ContextUsage,
  ContextUsageBreakdown,
  ExtensionAPI,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";

type UsageOptions = { contextWindow?: number };
type BreakdownOptions = { contextWindow?: number; pendingMessages?: AgentMessage[] };

interface Projection {
  tokens: number;
  model: AgentSession["model"];
  detached: boolean;
}

interface Installed {
  readonly session: AgentSession;
  readonly usage: AgentSession["getContextUsage"];
  readonly breakdown: AgentSession["getContextBreakdown"];
  readonly ownUsage: boolean;
  readonly ownBreakdown: boolean;
  readonly previousUsage: AgentSession["getContextUsage"];
  readonly previousBreakdown: AgentSession["getContextBreakdown"];
  readonly projection: Projection;
}

/**
 * Shows an estimated context occupancy in omp's own context displays until the
 * host reports fresh provider usage.
 *
 * The extension context has no reference to its `AgentSession`, so capture
 * probes the exported class for one synchronous `ctx.getContextUsage()` call
 * and restores the prototype in a `finally`. The live session is then shadowed
 * locally; the prototype is never left wrapped.
 */
export class ManualMeter {
  #session: AgentSession | undefined;
  #installed: Installed | undefined;

  /** Return the live session, capturing it through the host exports when needed. */
  session(pi: ExtensionAPI, ctx: ExtensionContext): AgentSession {
    const known = this.#session;
    if (known !== undefined && known.sessionManager === ctx.sessionManager) return known;
    this.#restore();
    this.#session = undefined;

    const proto = pi.pi.AgentSession?.prototype;
    if (proto === undefined || typeof proto.getContextUsage !== "function") {
      throw new Error("omp does not expose AgentSession.getContextUsage");
    }
    const original = proto.getContextUsage;
    let captured: AgentSession | undefined;
    const probe = function (this: AgentSession, options?: UsageOptions): ContextUsage | undefined {
      captured = this;
      return original.call(this, options);
    };

    try {
      proto.getContextUsage = probe;
      ctx.getContextUsage();
    } finally {
      if (proto.getContextUsage === probe) proto.getContextUsage = original;
    }

    if (captured === undefined) throw new Error("could not identify the live omp session");
    if (captured.sessionManager !== ctx.sessionManager) {
      throw new Error("captured omp session does not match the extension context");
    }
    this.#session = captured;
    return captured;
  }

  /**
   * Show `tokens` in the native context displays and refresh them with a
   * notice. Repeating with the same session only updates the estimate.
   */
  show(session: AgentSession, tokens: number, message: string): void {
    const projected = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
    let active = this.#installed;
    if (active !== undefined && active.session !== session) {
      this.#restore();
      active = undefined;
    }
    active = active ?? this.#install(session, projected);
    active.projection.tokens = projected;
    active.projection.model = session.model;
    this.#session = session;
    session.emitNotice("info", message);
  }

  /** Remove this meter's overrides, leaving any other owner's methods intact. */
  clear(): void {
    this.#restore();
    this.#session = undefined;
  }

  #install(session: AgentSession, tokens: number): Installed {
    const projection: Projection = { tokens, model: session.model, detached: false };
    const previousUsage = session.getContextUsage;
    const previousBreakdown = session.getContextBreakdown;

    const usage = function (this: AgentSession, options?: UsageOptions): ContextUsage | undefined {
      if (projection.detached || this.model !== projection.model) return previousUsage.call(this, options);
      const raw = options?.contextWindow ?? this.model?.contextWindow ?? 0;
      const contextWindow = Number.isFinite(raw) && raw > 0 ? raw : 0;
      const tokens = projection.tokens;
      return {
        tokens,
        contextWindow,
        percent: contextWindow > 0 ? (tokens / contextWindow) * 100 : 0,
      };
    };

    const breakdown = function (
      this: AgentSession,
      options?: BreakdownOptions,
    ): ContextUsageBreakdown | undefined {
      if (projection.detached || this.model !== projection.model) return previousBreakdown.call(this, options);
      const base = previousBreakdown.call(this, { contextWindow: options?.contextWindow });
      if (base === undefined) return undefined;

      const pending = options?.pendingMessages;
      const pendingTokens =
        pending !== undefined && pending.length > 0 ? this.agent.tokenizer.countMessages(pending) : 0;
      const tokens = projection.tokens + pendingTokens;
      const nonMessage =
        base.systemPromptTokens +
        base.systemToolsTokens +
        base.systemContextTokens +
        base.instructionFilesTokens +
        base.skillsTokens;
      return {
        ...base,
        anchored: false,
        usedTokens: tokens,
        messagesTokens: Math.max(0, tokens - nonMessage),
      };
    };

    const installed: Installed = {
      session,
      usage,
      breakdown,
      ownUsage: Object.hasOwn(session, "getContextUsage"),
      ownBreakdown: Object.hasOwn(session, "getContextBreakdown"),
      previousUsage,
      previousBreakdown,
      projection,
    };
    this.#installed = installed;
    session.getContextUsage = usage;
    session.getContextBreakdown = breakdown;
    return installed;
  }

  #restore(): void {
    const installed = this.#installed;
    if (installed === undefined) return;
    this.#installed = undefined;
    installed.projection.detached = true;
    const { session } = installed;
    if (session.getContextUsage === installed.usage) {
      if (installed.ownUsage) session.getContextUsage = installed.previousUsage;
      else Reflect.deleteProperty(session, "getContextUsage");
    }
    if (session.getContextBreakdown === installed.breakdown) {
      if (installed.ownBreakdown) session.getContextBreakdown = installed.previousBreakdown;
      else Reflect.deleteProperty(session, "getContextBreakdown");
    }
  }
}
