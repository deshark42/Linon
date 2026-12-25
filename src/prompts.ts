export const mergeThreshold = 16;

export const prompts = {
  system: [
    '# Context Management',
    'Manage your context to maintain continuity, accuracy, and coherence throughout long-running conversations.',
    'Adapt your compression strategy to the nature of the conversation.',
    'Preserve the information necessary to continue the interaction naturally and consistently, even after repeated compression.',
    'Proactively use `compress` when you no longer need the full detail of earlier exchanges.',
    'Keep user preferences, decisions and their reasons, unresolved matters, and useful references.',
    'Write each summary yourself. No template is required.',
    `Only merge summaries when at least ${mergeThreshold} are visible. Choose the earliest pair of adjacent summaries at the same level.`,
    'Treat reminders as suggestions and retrieve original context on demand with `decompress` or `search_context`.',
  ].join('\n\n'),
  compress: [
    'Summarize earlier exchanges or merge two summaries. The tool returns the new node ID. The summary replaces its source in the conversation from the next model request onward.',
    'For a new summary, start at the next compressible event and include consecutive events only. Use `context_status` if you are unsure where to start.',
    `A merge requires at least ${mergeThreshold} visible summaries. Read them from oldest to newest and merge the first adjacent pair at the same level. Summaries at the same level cover the same number of leaves. For example, N0-1 and N2-3 each cover two leaves.`,
  ].join('\n\n'),
  decompress: [
    'Read earlier context without changing the visible summaries. Use `search_context` if you do not know the ID.',
    'A merged node returns its two child summaries. A leaf node, a single event, or an event range returns the original messages in order.',
  ].join('\n\n'),
  search:
    'Search the original conversation and all summaries, including those hidden by later merges. Results show the newest matches first, each with an event or node ID and an excerpt. Use `decompress` to read more.',
  status:
    'Check token usage from the latest completed model request, the number of visible summaries, and the next event available for compression. The result uses the same <context-reminder> format as automatic reminders.',
  source:
    'One event ("E0"), an inclusive event range ("E0-5"), or exactly two summary node IDs in chronological order (["N0", "N1"]).',
  summary:
    'Write a summary that preserves what matters for the conversation to continue naturally. Choose the format and length that best suit the context.',
  target:
    'A summary node ("N0" or "N0-1"), a single event ("E5"), or an inclusive event range ("E5-9").',
  keyword: 'The exact text to find. Matching is case-sensitive.',
  page: 'Page number, starting at 1. Each page contains up to 10 matches.',
  expired: 'This status is stale after a later compression. Call context_status for current values.',
  blocked: 'Native context compaction is disabled; use the compress tool instead.',
  success: (id: string): string => `Compressed into summary ${id}.`,
  reference: (id: string): string => `Summary ${id}.`,
  error: (detail: string): string => `Context error: ${detail}`,
  contextLabel: 'Context:',
  tokenUnit: 'tokens',
  visibleSummariesLabel: 'Visible summaries:',
  nextEventLabel: 'Next compressible event:',
  hint: 'Consider summarizing earlier exchanges if you no longer need the full details.',
  mergeHint: 'Consider merging the earliest pair of adjacent summaries at the same level.',
  noResults: 'No matching context found.',
  errors: {
    anchorMissing: 'Cannot locate the current response; anchor id:',
    summaryType: 'Summary must be a string.',
    invalidRange: 'Invalid event range:',
    notBeforeAnchor: 'Range must come before the current response:',
    overlap: 'Range overlaps an already compressed event:',
    sourceType: 'Source must be an event range string or an array of two visible node ids.',
    mergeShape: 'Merging requires exactly two node ids.',
    notVisible: 'Both nodes must be currently visible.',
    notAdjacent: 'The nodes must be adjacent in context order.',
    levelMismatch: 'Only nodes at the same level can be merged.',
    mergeCount: `Wait until at least ${mergeThreshold} summaries are visible before merging.`,
    mergeEarliest: 'The earliest adjacent summaries at the same level are',
    metadata: 'Cannot resolve the leaf ranges; node metadata is incomplete.',
    persist: 'Could not save summary',
    emptyTarget: 'Decompress target is empty; provide a node id or event range.',
    missingChildren: 'Missing child summaries for node',
    unknownNode: 'Unknown summary node:',
    invalidTarget:
      'Expected a node id (for example "N0" or "N0-1") or an event id or range (for example "E5" or "E5-9"), got',
    emptyKeyword: 'Search keyword is empty.',
    page: 'Page must be a positive integer.',
    gap: 'Cannot skip events; next compressible event is',
    outsideBranch: 'Event range is outside the current branch:',
  },
};
