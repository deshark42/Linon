export const summaryTokenLimit = 256;

function tokenCount(tokens: number): string {
  return `${tokens.toLocaleString('en-US')} ${tokens === 1 ? 'token' : 'tokens'}`;
}

function summaryUsage(tokens: number, exact: boolean): string {
  return `${exact ? '' : '≤'}${tokens}/${summaryTokenLimit} tokens`;
}

export const prompts = {
  system: (threshold: number, forceThreshold: number): string => [
    '# Context Management',
    'A step consists of one assistant message and the results of any tools it calls. The harness marks the end of each step with a tag like `<step-end id="s0" />`.',
    'Use `ctx_note` to summarize related steps together. The harness saves summaries in order from `s0`, holding later ones until you fill any gaps. When context is rebuilt, each saved summary may replace the steps it covers. Write it so that you can pick up the conversation where you left off.',
    Math.ceil(threshold) < Math.ceil(forceThreshold)
      ? `At ${tokenCount(Math.ceil(threshold))}, the harness will remind you to rebuild your context. Choose a natural pause in the conversation to call \`ctx_rebuild\`. The harness will issue up to three more reminders before automatically rebuilding at ${tokenCount(Math.ceil(forceThreshold))}.`
      : `The harness rebuilds automatically at ${tokenCount(Math.ceil(forceThreshold))}.`,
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
    'Summarize what you said, did and learned during the specified steps. Include relevant harness messages within the range.',
    'When merging step summaries, include the user and harness messages preceding each group of steps. After a context rebuild, a higher-level summary may replace everything it covers, including user messages.',
  ].join('\n\n'),
  revise: 'Replace a summary or discard a pending one. After correcting a saved summary, check its ancestors and revise them if necessary.',
  zoom: 'Read earlier messages or expand a summary by one level. A step summary returns the original steps. A merged summary returns its two child summaries and any messages it covers directly.',
  search: 'Search messages and lower-level summaries hidden by the summaries in your current context. Returns excerpts, newest first, with their sources and IDs for `ctx_zoom`.',
  searchHit: (id: string, source: string, excerpt: string): string => `${id} [${source}]: ${excerpt}`,
  status: 'Check context usage, the next unsummarized step, pending summaries and upcoming merges.',
  rebuild: 'Request a context rebuild using saved summaries. You can call this at any time, including alongside `ctx_note`. The harness waits for all tools in this response to finish before rebuilding.',
  rebuildRequested: 'Done.',
  rebuildRetry: 'The harness could not rebuild context. You can retry with `ctx_rebuild`.',
  projectionFailed: 'The harness could not apply the saved context view to this request. Check the visible history before continuing.',
  source: 'Use `"s0"` for a single step or `"s0-5"` for an inclusive range containing no user messages. To merge summaries, pass the two IDs in the order shown, e.g. `["n0", "n1"]`.',
  summary: `One sentence or paragraph, at most ${summaryTokenLimit} tokens.`,
  reviseTarget: 'A saved summary ID like `"n1"` or `"n0-3"`, or the exact range of a pending summary like `"s13-20"`.',
  replacementSummary: `The complete replacement, at most ${summaryTokenLimit} tokens. Pass \`null\` to discard a pending summary.`,
  target: 'A single step `"s5"`, an inclusive range `"s5-9"`, the messages between s4 and s5 `"g5"`, or a summary `"n0"` or `"n0-1"`.',
  keyword: 'Exact, case-sensitive text to find.',
  page: 'Optional. Defaults to `1`. Up to 10 matches per page.',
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
  success: (id: string, tokens: number, exact: boolean): string =>
    `Saved ${id} (${summaryUsage(tokens, exact)}).`,
  revised: (id: string, tokens: number, exact: boolean): string =>
    `Updated ${id} (${summaryUsage(tokens, exact)}).`,
  pending: (range: string, tokens: number, exact: boolean): string =>
    `Pending ${range} (${summaryUsage(tokens, exact)}).`,
  pendingUpdated: (range: string, tokens: number, exact: boolean): string =>
    `Updated pending summary for ${range} (${summaryUsage(tokens, exact)}).`,
  discarded: (range: string): string => `Discarded pending summary for ${range}.`,
  displaced: (range: string): string => `Discarded the entire pending summary for ${range} because it overlaps a newly saved summary.`,
  fillGap: (range: string): string => `Summarize ${range} to save the next pending summary automatically.`,
  fillGaps: (ranges: readonly string[]): string => `Summarize ${ranges.join(', ')} separately to save the next pending summary automatically.`,
  automaticLabel: 'Automatically saved:',
  automatic: (id: string, range: string): string => `${id}: ${range}`,
  autoFailed: (range: string, detail: string): string => `Could not save ${range} automatically. It remains pending. ${detail}`,
  error: (detail: string): string => `Context error: ${detail}`,
  contextLabel: 'Context:',
  tokenUnit: 'tokens',
  visibleSummariesLabel: 'Visible summaries:',
  nextStepLabel: 'Next unsummarized step:',
  nextLeafLabel: 'Next leaf:',
  predictedLabel: (nextLeaf: number): string => `After saving n${nextLeaf}:`,
  pendingSummariesLabel: 'Pending summaries:',
  pendingLabel: 'Pending merges:',
  ancestorsLabel: 'Ancestors:',
  ancestor: (id: string, summary: string): string => `${id}: ${summary}`,
  merge: (left: string, right: string): string => `${left}, ${right}`,
  hint: 'Consider summarizing completed steps at a natural pause.',
  rebuildHint: (stage: number, forceThreshold: number): string => {
    const limit = `The harness will rebuild automatically at ${tokenCount(Math.ceil(forceThreshold))}.`;
    switch (stage) {
      case 1: return `Consider \`ctx_rebuild\` at a natural pause. ${limit}`;
      case 2: return `Prepare to call \`ctx_rebuild\` soon. ${limit}`;
      case 3: return `Call \`ctx_rebuild\` before starting more work. ${limit}`;
      default: return `Final reminder. ${limit} Save essential details and call \`ctx_rebuild\` now.`;
    }
  },
  noResults: 'No matches on this page of hidden history.',
  errors: {
    anchorMissing: 'Cannot locate the assistant response that made this call.',
    summaryType: 'Provide the complete summary as text.',
    summaryTooLong: (tokens: number, exact: boolean): string => {
      const reason = exact ? 'Summary too long' : 'Summary may be too long';
      const bound = exact ? '' : 'conservative upper bound ';
      return `${reason} (${bound}${tokens}/${summaryTokenLimit} tokens). Please try shortening or splitting the summary.`;
    },
    invalidRange: 'Invalid step range:',
    incomplete: (step: number): string => step === 0
      ? 's0 is not complete. Wait for its tool results.'
      : `s${step} is not complete. Summarize through s${step - 1} at most.`,
    notBeforeAnchor: (step: number): string => step === 0
      ? 'No earlier steps to summarize.'
      : `Summarize through s${step - 1} at most.`,
    overlap: (next: number): string => `Already summarized through s${next - 1}. Start at s${next}.`,
    userBoundary: (boundaries: readonly number[], original: string, parts: readonly string[]): string => {
      const where = boundaries.length === 1
        ? `User message before s${boundaries[0]}`
        : `User messages before s${boundaries.join(', s')}`;
      const split = parts.join(parts.length === 2 ? ' and ' : ', ');
      return `${where}. Split ${original} into ${split}.`;
    },
    sourceType: 'Provide a step range or an ordered pair of node IDs.',
    mergeShape: 'A merge takes exactly two child IDs.',
    notAligned: (left: string, right: string): string => `Cannot merge ${left} and ${right}.`,
    notNeeded: 'This pair is not ready to merge. Check pending merges with ctx_status.',
    missingChildren: (ids: readonly string[]): string => ids.length === 1
      ? `Summary ${ids[0]} does not exist.`
      : `Summaries ${ids.join(', ')} do not exist.`,
    duplicate: (id: string): string => `${id} already exists. Use ctx_revise to correct it.`,
    metadata: 'Cannot determine which steps the children cover.',
    persist: 'Could not save summary',
    emptyTarget: 'Provide a step, range, gap, or node ID.',
    unknownNode: 'Unknown summary node:',
    invalidTarget: 'Expected a step, range, gap, or node ID such as `"s5"`, `"s5-9"`, `"g5"`, or `"n0-1"`. Received',
    emptyKeyword: 'Provide text to search for.',
    page: 'Page must be a positive integer.',
    pendingOverlap: (range: string, conflicts: readonly string[]): string =>
      `${range} overlaps ${conflicts.join(', ')}. Submit non-overlapping ranges.`,
    pendingDuplicate: (range: string): string => `${range} is already pending. Use ctx_revise to replace it.`,
    pendingConflict: (range: string): string => `Multiple changes to ${range} in one response. None applied. Submit one change for this range.`,
    pendingMissing: (range: string): string => `No pending summary for ${range}. Check ctx_status for exact ranges.`,
    formalDelete: (id: string): string => `Cannot delete ${id}. Only pending summaries can be discarded.`,
    invalidRevision: 'Provide a saved summary ID or the exact step range of a pending summary.',
    pendingPersist: (range: string, detail: string): string => `Could not store the change to ${range}. ${detail}`,
    outsideBranch: 'The requested history is unavailable.',
    emptyGap: 'No messages in this gap.',
  },
};
