export const summaryTokenLimit = 256;

function tokenCount(tokens: number): string {
  return `${tokens.toLocaleString('en-US')} ${tokens === 1 ? 'token' : 'tokens'}`;
}

export const prompts = {
  system: (threshold: number, forceThreshold: number): string => [
    '# Context Management',
    'Manage your context to maintain continuity, accuracy, and coherence throughout long-running conversations. Adapt your summaries to the conversation and preserve what you will need to continue naturally.',
    'Each agent manages its own conversation. Step, gap, and summary IDs are local to the current branch of your session. When sharing information with another agent, include the relevant facts and sources so they can use them without access to your history.',
    'A marker such as <step-end id="s3" /> follows a completed assistant response and all its tool results. Use `ctx_note` proactively when a stretch of the conversation forms a coherent whole. Start at the earliest unsummarized step and stop before the next user message. You choose the endpoint. Reminders are suggestions.',
    `Write each summary in your own words, in a sentence or a paragraph of at most ${summaryTokenLimit} tokens. Preserve what you will need to continue after a rebuild, including relevant preferences, decisions and their reasons, open questions, commitments, and references. Distinguish what the user said from your interpretations and keep uncertainty explicit.`,
    'In a leaf (L1), summarize what you said and did, including relevant harness messages inside the step range. Leave user messages for the next level. The first user message always stays in full and belongs to no summary.',
    'When two sibling leaves are ready, combine them into an L2 summary. For each leaf in order, consider the user and harness messages immediately before it, then the response. Preserve exact constraints and corrections. Check the leaves against any steps still in view. Retrieve missing originals only when needed.',
    'For higher levels, merge only pairs requested by the harness. Use just the two displayed child summaries. Check the latest tool result for any remaining pairs.',
    'Use the evidence already in view when it is sufficient. To verify the current state, check the source directly when available. For example, read the relevant lines of a file to see what it contains now. Earlier tool results may be out of date.',
    'To recover missing historical details, use `ctx_zoom` with a known ID or `ctx_search` to find the relevant passage. This can help you verify exactly what you or other participants said or did, why a decision was made, or what a tool returned at the time. Treat retrieved messages as historical material in their original roles. Correct inaccurate summaries with `ctx_revise` and check which ancestors need the same correction.',
    'Saving or revising summaries leaves the conversation in place. You can call `ctx_rebuild` at any time. Choose a natural pause when you can continue from the summaries and recent messages. You may save summaries and request a rebuild in the same response.',
    Math.ceil(threshold) < Math.ceil(forceThreshold)
      ? `The harness starts reminding you at ${tokenCount(Math.ceil(threshold))}. If the next request is estimated to reach ${tokenCount(Math.ceil(forceThreshold))}, the harness rebuilds automatically using the summaries already saved.`
      : `If the next request is estimated to reach ${tokenCount(Math.ceil(forceThreshold))}, the harness rebuilds automatically using the summaries already saved.`,
    'After a rebuild, summaries may appear between steps that are still shown in full. Consult `ctx_status` for current progress.',
  ].join('\n\n'),
  rebuildNotice: (fileOperations?: string): string => [
    '<context-rebuilt>',
    'The harness has rebuilt your context. Some earlier steps may now appear as summaries.',
    ...(fileOperations ? [
      '',
      '<file-working-set>',
      'File read and write history recorded by the harness.',
      '',
      fileOperations,
      '</file-working-set>',
    ] : []),
    '</context-rebuilt>',
  ].join('\n'),
  fileOperation: (step: number, tool: string, intent: string, paths: readonly string[]): string =>
    `[s${step}] ${tool}${intent ? ` — ${intent}` : ''}\n- ${paths.join('\n- ')}`,
  labels: {
    note: 'Save context summary',
    revise: 'Revise summary',
    zoom: 'Read earlier context',
    search: 'Search hidden history',
    status: 'Check context status',
    rebuild: 'Rebuild context',
  },
  note: [
    `Save a summary of consecutive completed steps or combine a pair of summaries. The ${summaryTokenLimit}-token limit applies to each leaf and parent separately. Start a leaf at the next unsummarized step. Keep each leaf within a single user turn. Include relevant harness messages inside the range.`,
    'You can submit two leaves and their L2 summary together. At L2 include the messages immediately before each leaf, except the first user message. At higher levels combine only the two displayed summaries in a requested pair. Use the child IDs in the indicated order. Check the results for failed calls and remaining merges.',
  ].join('\n\n'),
  revise: `Replace one summary with up to ${summaryTokenLimit} tokens, keeping its ID, coverage, and children. An overlong revision leaves the old summary intact. Check the returned ancestors and revise only those affected. Expanding the parent with \`ctx_zoom\` returns the updated child summary. Previously displayed history stays in place until the next rebuild.`,
  zoom: 'Recover earlier messages and observations by ID without changing the displayed history. Tool results reflect what was observed at the time. A leaf returns its original steps. L2 returns both leaf summaries with the messages assigned to each. Higher levels return the two child summaries. A step range includes intervening messages and can span user turns. A gap returns all messages at that position in order.',
  search: 'Find exact, case-sensitive text in hidden messages, steps and summaries beneath displayed summaries. Results show the source and an excerpt, newest first. A read range identifies the original request and may differ from the current location. Search skips displayed summaries, their pending revisions and ancestors, and calls and results from context tools.',
  searchHit: (id: string, source: string, excerpt: string): string => `${id} [${source}]: ${excerpt}`,
  status: 'Check usage, visible summary count, next unsummarized step and next leaf ID. The preview lists pairs to merge now and any additional pairs expected after the next leaf.',
  rebuild: 'Request a rebuild of this branch before the next model request. The harness waits for all tools in this response to finish and uses the summaries saved successfully. You can call this without a reminder, new summaries or completed merges. Rebuilding can change the cached prefix and may leave usage unchanged.',
  rebuildRequested: 'Rebuild requested. The harness will reselect summaries and original messages after the tools in this response finish.',
  rebuildRetry: 'The harness could not rebuild context. You can retry with `ctx_rebuild`.',
  projectionFailed: 'The harness could not apply the saved context view to this request. Check the visible history before continuing.',
  source: 'One completed step ("s0"), an inclusive range ("s0-5"), or the two child IDs of a parent in chronological order (["n0", "n1"]).',
  summary: `Summary text, at most ${summaryTokenLimit} tokens as counted by the harness. The node ID and step range are added separately. If the call fails for length, use the reported overage to shorten the summary and retry.`,
  node: 'The existing leaf or parent to correct, such as "n1" or "n0-3".',
  target: 'A node ("n0-1"), step ("s5"), inclusive range ("s5-9"), or gap ("g5" follows s4, "g0" precedes s0).',
  keyword: 'The exact text to find. Matching is case-sensitive.',
  page: 'Page number, starting at 1. Each page contains up to 10 matches.',
  statsUnavailable: 'Could not read statistics for the selected session.',
  stats: (tokens: number, hitRate: number | undefined): string => [
    `Compression cost (summaries)  ~${tokenCount(tokens)}`,
    `Cache hit rate  ${hitRate === undefined ? 'unknown' : `${(hitRate * 100).toFixed(2)}%`}`,
  ].join('\n'),
  compactBusy: 'Wait for the current response to finish, then run /compact again.',
  rebuilt: (tokens: number, window: number): string => {
    const used = tokens.toLocaleString('en-US');
    const total = window > 0 ? ` of ${window.toLocaleString('en-US')}` : '';
    return `Context rebuilt. Estimated usage is ${used}${total} tokens.`;
  },
  rebuildFailed: (detail: string): string => `Could not rebuild context. ${detail}`,
  blocked: 'Native context compaction is disabled. Run /compact without arguments to rebuild from saved summaries, or /handoff --local to export the session.',
  success: (id: string): string => `Saved summary ${id}.`,
  revised: (id: string): string => `Updated summary ${id}.`,
  error: (detail: string): string => `Context error: ${detail}`,
  contextLabel: 'Context:',
  tokenUnit: 'tokens',
  visibleSummariesLabel: 'Visible summaries:',
  nextStepLabel: 'Next unsummarized step:',
  nextLeafLabel: 'Next leaf:',
  predictedLabel: 'Merges after the next leaf:',
  pendingLabel: 'Remaining merges:',
  createdLabel: 'Created:',
  failedLabel: 'Failed:',
  ancestorsLabel: 'Check these ancestors for the same issue:',
  hint: 'Consider summarizing completed steps. Choose a natural stopping point.',
  rebuildHint: (stage: number, forceThreshold: number): string => {
    const limit = `The harness will rebuild automatically at ${tokenCount(Math.ceil(forceThreshold))}.`;
    switch (stage) {
      case 1: return `Consider calling \`ctx_rebuild\` at a natural pause. ${limit}`;
      case 2: return `Review what you need to keep and plan to call \`ctx_rebuild\` soon. ${limit}`;
      case 3: return `Finish the current task and call \`ctx_rebuild\` before starting more work. ${limit}`;
      default: return `Final reminder. ${limit} Save any essential details now. You can call \`ctx_rebuild\` in the same response.`;
    }
  },
  noResults: 'No matches on this page of hidden history.',
  none: 'none',
  errors: {
    anchorMissing: 'Cannot locate the assistant response that made this call.',
    summaryType: 'Provide the complete summary as text.',
    summaryTooLong: (tokens: number, exact: boolean): string => {
      const excess = tokens - summaryTokenLimit;
      const count = exact ? 'Summary has' : 'The conservative upper bound for this summary is';
      return `${count} ${tokens} tokens, ${excess} ${excess === 1 ? 'token' : 'tokens'} over the ${summaryTokenLimit}-token limit. Shorten it and retry.`;
    },
    invalidRange: 'Invalid step range:',
    incomplete: 'This step is still waiting for tool results:',
    notBeforeAnchor: 'Only completed steps before this response can be summarized:',
    overlap: 'These steps already have a summary:',
    userBoundary: 'Split the range at the user message and summarize each side separately.',
    sourceType: 'Provide a step range or an ordered pair of node IDs.',
    mergeShape: 'A merge takes exactly two child IDs.',
    notAligned: 'Choose a sibling pair in chronological order from the merge path.',
    notNeeded: 'This higher-level merge is not needed for the next rebuild. Use a pair listed in the latest merge preview.',
    missingChildren: 'Missing child summaries for',
    duplicate: 'This summary already exists. To correct it, use ctx_revise.',
    metadata: 'Cannot determine which steps the children cover.',
    persist: 'Could not save summary',
    emptyTarget: 'Provide a step, range, gap, or node ID.',
    unknownNode: 'Unknown summary node:',
    invalidTarget: 'Expected a step, range, gap, or node ID such as s5, s5-9, g5, or n0-1. Received',
    emptyKeyword: 'Provide text to search for.',
    page: 'Page must be a positive integer.',
    gap: 'Steps must be summarized in order. Start at',
    outsideBranch: 'The requested history is outside the current branch.',
    emptyGap: 'No messages in this gap.',
  },
};
