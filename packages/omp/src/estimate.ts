import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import {
  createSessionDateCwdReminderJournal,
  DateCwdReminderInjector,
  type DateCwdReminderJournal,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { convertToLlm, wrapSteeringForModel } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isLegacyImageDescription } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-coding-agent/utils/local-date";
import { normalizePromptPath } from "@oh-my-pi/pi-coding-agent/utils/prompt-path";
import type { State } from "@linon/core";
import { prompts } from "@linon/core/prompts";
import { project, type HistorySnapshot } from "./history.ts";

/**
 * Cost of the request the saved view now describes, measured with the live
 * tokenizer: the system prompt and active tool schemas, the plugin prompt when
 * the cached turn does not already carry it, and every message the send path
 * would carry. Nothing is sent and no session data is written.
 */
export function estimateContext(
  session: AgentSession,
  entries: readonly SessionEntry[],
  snapshot: HistorySnapshot,
  state: State,
  threshold: number,
  forceThreshold: number,
  /**
   * The guidance block the previous prompt turn registered. An idle rebuild
   * still sees that block as the retained system prompt; it is replaced by the
   * active one rather than counted beside it.
   */
  previousGuidance?: string,
): number {
  const tokenizer = session.agent.tokenizer;
  const guidance = prompts.system(threshold, forceThreshold);
  const active = session.systemPrompt.includes(guidance);
  const stale =
    previousGuidance !== undefined &&
    previousGuidance !== guidance &&
    session.systemPrompt.includes(previousGuidance)
      ? previousGuidance
      : undefined;
  const nonMessage =
    computeNonMessageTokens(session, tokenizer, session.settings.revision) -
    (stale === undefined ? 0 : tokenizer.countTokens([stale]));
  const pluginPrompt = active ? 0 : tokenizer.countTokens(guidance);

  // The SDK drops descriptions recorded for an older model before the context
  // hook runs, so the saved view never contains them either.
  const source = session.messages.some(isLegacyImageDescription)
    ? session.messages.filter(message => !isLegacyImageDescription(message))
    : session.messages;
  const projected = wrapSteeringForModel(
    project(source, snapshot.events, state, entries, snapshot),
  );

  // The provider appends the date/cwd reminder after conversion. Reproduce its
  // placement from this branch's recorded reminders with a short-lived journal:
  // a placement this estimate derives is kept in memory, never appended.
  const placements = [...createSessionDateCwdReminderJournal(session.sessionManager).load()];
  const journal: DateCwdReminderJournal = {
    load: () => placements,
    record: placement => placements.push(placement),
  };
  const messages = new DateCwdReminderInjector(journal).transform(
    {
      systemPrompt: session.systemPrompt,
      messages: convertToLlm(projected, session.model),
    },
    formatLocalCalendarDate(),
    normalizePromptPath(session.sessionManager.getCwd()),
  ).messages;
  return nonMessage + pluginPrompt + tokenizer.countMessages(messages);
}
