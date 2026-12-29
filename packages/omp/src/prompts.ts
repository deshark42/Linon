import { tokenCount } from '@linon/core/prompts';

export const ompPrompts = {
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
};
