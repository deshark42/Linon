export const summaryTokenLimit = 512;

export function tokenCount(tokens: number): string {
  return `${tokens.toLocaleString('en-US')} ${tokens === 1 ? 'token' : 'tokens'}`;
}

function summaryUsage(tokens: number, exact: boolean): string {
  return `${exact ? '' : '≤'}${tokens}/${summaryTokenLimit} tokens`;
}

const rebuildAtNextPause = 'Call `ctx_rebuild` at the next natural pause in the conversation.';

function rebuildDeadline(forceThreshold: number): string {
  return `You must rebuild before context usage reaches ${tokenCount(Math.ceil(forceThreshold))}.`;
}

export const prompts = {
  system: (threshold: number, forceThreshold: number): string => [
    '# Context Management',
    'You are responsible for managing your own context throughout the conversation. Do so proactively and without interrupting the natural flow of the conversation.',
    'A step consists of one assistant message and the results of any tools it calls. The harness marks the end of each step with a tag like `<step-end id="s0" />`.',
    'Use `ctx_note` regularly to summarize related steps together. Choose natural boundaries in the conversation. Do not wait until your context is nearly full to start summarizing.',
    'The harness saves summaries in order from `s0`, holding later ones until you fill any gaps. Adjacent summaries can be merged into higher-level summaries. Resolve pending merges as they become available.',
    'When context is rebuilt, each summary may replace everything it covers. Preserve the details, nuances and connections you are likely to need later. Write each summary so that you can continue the conversation naturally without having to retrieve the original messages.',
    'Saving summaries alone does not free up context. Resolve pending merges, then use `ctx_rebuild` to apply summaries. Unsummarized steps remain in full after a rebuild.',
    Math.ceil(threshold) < Math.ceil(forceThreshold)
      ? `At ${tokenCount(Math.ceil(threshold))}, the harness will remind you to rebuild your context. ${rebuildAtNextPause} ${rebuildDeadline(forceThreshold)}`
      : rebuildDeadline(forceThreshold),
  ].join('\n\n'),
  rebuildNotice: (fileOperations?: string): string => [
    '<context-rebuilt>',
    'Your context has been rebuilt. Some earlier steps may now appear as summaries.',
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
    'Preserve information that may matter later, even if it is not immediately relevant. A good summary lets you continue the conversation without revisiting the original messages.',
    'When merging summaries, include the user and harness messages preceding each group of steps. A higher-level summary may replace everything it covers, including user messages.',
  ].join('\n\n'),
  revise: 'Replace a summary or discard a pending one. After correcting a saved summary, check its ancestors and revise them if necessary.',
  zoom: [
    'Retrieve original messages or expand a summary by one level when essential details are missing from your current context.',
    'A step summary returns the original steps. A merged summary returns its two child summaries and any messages it covers directly.',
    'Original steps may consume substantial context. Retrieve only the specific details you need.',
  ].join('\n\n'),
  search: 'Search messages and lower-level summaries hidden by the summaries in your current context. Returns excerpts, newest first, with their sources and IDs for `ctx_zoom`.',
  searchHit: (id: string, source: string, excerpt: string): string => `${id} [${source}]: ${excerpt}`,
  status: 'Check context usage, the next unsummarized step, pending summaries and upcoming merges.',
  rebuild: 'Request a context rebuild using saved summaries. Fails if any pending merges remain or another tool in the same response fails; resolve merges with `ctx_note` first. The harness waits for all tools in this response to finish before checking pending merges and rebuilding.',
  rebuildRequested: 'Done.',
  rebuildRetry: 'The harness could not rebuild context. You can retry with `ctx_rebuild`.',
  projectionFailed: 'The harness could not apply the saved context view to this request. Check the visible history before continuing.',
  source: [
    'Use `"s0"` for a single step or `"s0-5"` for an inclusive range. A range cannot cross user messages. Split it into separate summaries at each user message boundary.',
    'To merge two summaries, pass their IDs in order, e.g. `["n0", "n1"]`.',
  ].join('\n\n'),
  summary: `A concise, self-contained summary of at most ${summaryTokenLimit} tokens. Use only as much space as needed. A single sentence may be enough.`,
  reviseTarget: 'A saved summary ID like `"n1"` or `"n0-3"`, or the exact range of a pending summary like `"s13-20"`.',
  replacementSummary: `The complete replacement, at most ${summaryTokenLimit} tokens. Pass \`null\` to discard a pending summary.`,
  target: 'A single step `"s5"`, an inclusive range `"s5-9"`, the messages between s4 and s5 `"g5"`, or a summary `"n0"` or `"n0-1"`.',
  keyword: 'Exact, case-sensitive text to find.',
  page: 'Optional. Defaults to `1`. Up to 10 matches per page.',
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
  hint: 'Use `ctx_note` now to summarize completed steps. Group related steps together and preserve what you are likely to need later in the conversation.',
  mergeHint: 'Resolve the pending merges above.',
  rebuildHint: (stage: number, forceThreshold: number): string => {
    const limit = rebuildDeadline(forceThreshold);
    switch (stage) {
      case 1: return `Use \`ctx_note\` to catch up on unsummarized steps and resolve pending merges. ${rebuildAtNextPause}\n\n${limit}`;
      case 2: return `Prepare to rebuild your context soon. Summarize any remaining steps with \`ctx_note\`, resolve pending merges and call \`ctx_rebuild\`.\n\n${limit}`;
      case 3: return `Prioritize context management now. Summarize outstanding steps with \`ctx_note\` and call \`ctx_rebuild\` before continuing the conversation.\n\n${limit}`;
      default: return `Final reminder. Save essential context with \`ctx_note\` and call \`ctx_rebuild\` immediately.\n\n${limit} Unsummarized steps will remain in full.`;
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
    pendingMerges: (pairs: readonly (readonly [string, string, string])[]): string => [
      'Resolve all pending merges before calling `ctx_rebuild`.',
      '',
      'Pending merges:',
      ...pairs.map(([left, right]) => `${left}, ${right}`),
    ].join('\n'),
    otherToolFailures: (tools: readonly string[]): string => [
      'Cannot rebuild context while another tool call in this response failed.',
      '',
      'Failed tool calls:',
      ...tools,
    ].join('\n'),
    outsideBranch: 'The requested history is unavailable.',
    emptyGap: 'No messages in this gap.',
  },
};
