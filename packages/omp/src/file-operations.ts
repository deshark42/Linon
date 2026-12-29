import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type { ToolResultMessage } from '@oh-my-pi/pi-ai';
import { splitMagicSections } from '@oh-my-pi/pi-coding-agent/edit/magic-sections';
import { getEditInputPaths } from '@oh-my-pi/pi-coding-agent/tools/details/edit';
import { patchInputDialect, patchInputPaths } from '@oh-my-pi/pi-utils/edit-input-paths';
import { prompts } from '@linon/core/prompts';
import type { HistorySnapshot } from './history.ts';
import { isRecord } from './serialize.ts';

type FileTool = 'read' | 'write' | 'edit';

/** Custom-wire apply_patch calls are edits even though the wire keeps that name. */
const FILE_TOOLS: Partial<Record<string, FileTool>> = {
  read: 'read',
  write: 'write',
  edit: 'edit',
  apply_patch: 'edit',
};
const READ_URL_PATH = /^(?:https?:\/\/?|www\.)/i;

/**
 * Format the newest successful file operations that survive in `snapshot`.
 *
 * Steps are visited newest first. Within one Step, calls are visited newest
 * first only to fill the capacity, then restored to their declared order. A
 * read contributes one operation (and its declared range selectors), a write
 * one path, and an edit every successfully touched path. Calls whose Step is
 * incomplete or whose result failed are omitted, except that a failed
 * multi-file edit still contributes the files it reports as applied.
 * Directory reads, internal URLs, and non-file writes are not entries.
 */
export function fileOperations(snapshot: HistorySnapshot, limit: number): string {
  const blocks: string[] = [];
  const capacity = Math.floor(limit);

  for (let index = snapshot.events.length - 1; index >= 0 && blocks.length < capacity; index -= 1) {
    const event = snapshot.events[index]!;
    if (event.kind !== 'step' || event.complete === false || event.ids.length < 2) continue;

    const assistantId = event.ids[0]!;
    const assistant = snapshot.rawByEntry
      .get(assistantId)
      ?.find((message) => message.role === 'assistant');
    if (assistant === undefined || assistant.role !== 'assistant') continue;

    const results = toolResults(event.ids, snapshot.rawByEntry);
    const selected: string[] = [];
    for (
      let blockIndex = assistant.content.length - 1;
      blockIndex >= 0 && blocks.length + selected.length < capacity;
      blockIndex -= 1
    ) {
      const block = assistant.content[blockIndex]!;
      if (block.type !== 'toolCall') continue;
      const tool = FILE_TOOLS[block.name];
      if (tool === undefined) continue;
      const result = results.get(block.id);
      if (result === undefined || FILE_TOOLS[result.toolName] !== tool) continue;
      // A multi-file edit can fail overall while still reporting files that
      // landed. Only those explicitly recorded as applied are usable.
      if (result.isError === true && (tool !== 'edit' || !hasSuccessfulEditFile(result.details))) {
        continue;
      }

      const paths = pathsFor(tool, block.arguments, result.details);
      if (paths.length === 0) continue;

      selected.push(prompts.fileOperation(event.step, tool, sanitizeInline(intentOf(block)), paths));
    }

    blocks.push(...selected.reverse());
  }

  return blocks.join('\n\n');
}

/**
 * The Step entry carries its assistant id first, then its toolResult ids in
 * completion order. Matching by toolCallId keeps that order irrelevant.
 */
function toolResults(
  ids: readonly string[],
  rawByEntry: ReadonlyMap<string, AgentMessage[]>,
): Map<string, ToolResultMessage> {
  const results = new Map<string, ToolResultMessage>();
  for (let index = 1; index < ids.length; index += 1) {
    for (const message of rawByEntry.get(ids[index]!) ?? []) {
      if (message.role === 'toolResult') results.set(message.toolCallId, message);
    }
  }
  return results;
}

function intentOf(call: { intent?: string; arguments: Record<string, unknown> }): string {
  if (typeof call.intent === 'string') return call.intent;
  const legacy = call.arguments.i;
  return typeof legacy === 'string' ? legacy : '';
}

function pathsFor(tool: FileTool, args: Record<string, unknown>, details: unknown): string[] {
  const declared =
    tool === 'read'
      ? readPaths(args, details)
      : tool === 'write'
        ? writePaths(args, details)
        : editPaths(args, details);
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const path of declared) {
    const safe = sanitizeInline(path);
    if (
      safe === '' ||
      seen.has(safe) ||
      !isFileTarget(safe) ||
      (tool === 'read' && READ_URL_PATH.test(safe)) ||
      isDirectoryPath(safe)
    ) {
      continue;
    }
    seen.add(safe);
    paths.push(safe);
  }
  return paths;
}

function readPaths(args: Record<string, unknown>, details: unknown): string[] {
  if (isRecord(details) && (details.isDirectory === true || details.kind === 'url')) return [];
  if (isRecord(details) && Array.isArray(details.displayReadTargets)) {
    const links = details.displayReadTargetLinks;
    // A delimited result resolves a link for every part that read; a null link
    // marks a failed part, which contributes nothing to the working set.
    if (!Array.isArray(links)) return [];
    const paths: string[] = [];
    for (const [index, target] of details.displayReadTargets.entries()) {
      const link = links[index];
      if (typeof target !== 'string' || target.trim() === '') continue;
      if (typeof link !== 'string') continue;
      const display = readDisplayPath(target, [link]);
      if (display !== '') paths.push(display);
    }
    return paths;
  }
  return singleReadPath(args, details);
}

/**
 * The declared paths behind a read result, for a search source label.
 *
 * Unlike the working set this keeps directory and URL reads, because the label
 * describes the call that produced the text. A delimited read lists every part
 * the call declared, including a failed part whose error text is in the result;
 * the label is never attributed to one part.
 */
export function readSourcePaths(args: Record<string, unknown>, details: unknown): string[] {
  return [...new Set(readTargetPaths(args, details))];
}

/**
 * A delimited read records one display target per part, whether the part
 * succeeded or failed. A label describes the whole call, so it names every
 * declared part and never attributes the result to one surviving sibling.
 */
function readTargetPaths(args: Record<string, unknown>, details: unknown): string[] {
  if (isRecord(details) && Array.isArray(details.displayReadTargets)) {
    const links = Array.isArray(details.displayReadTargetLinks) ? details.displayReadTargetLinks : [];
    const paths: string[] = [];
    for (const [index, target] of details.displayReadTargets.entries()) {
      if (typeof target !== 'string' || target.trim() === '') continue;
      const link = links[index];
      const display = readDisplayPath(target, typeof link === 'string' ? [link] : []);
      if (display !== '') paths.push(display);
    }
    // A result without usable targets still came from a declared argument.
    // Fall back to that argument rather than dropping the label.
    if (paths.length > 0) return paths;
    return singleReadPath(args, details);
  }
  return singleReadPath(args, details);
}

function singleReadPath(args: Record<string, unknown>, details: unknown): string[] {
  const declared = typeof args.path === 'string' ? args.path : '';
  if (declared === '') return [];
  const path = translateLegacyReadPath(args, declared);
  const display = readDisplayPath(path, readDetailSources(details));
  return display === '' ? [] : [display];
}

function writePaths(args: Record<string, unknown>, details: unknown): string[] {
  if (isRecord(details) && (details.touchesNoFiles === true || details.kind === 'url')) return [];
  return typeof args.path === 'string' ? [args.path] : [];
}

function editPaths(args: Record<string, unknown>, details: unknown): string[] {
  const recorded = recordedEditPaths(details);
  if (recorded === undefined) {
    if (isRecord(details) && typeof details.rejected === 'string' && details.rejected.trim() !== '') {
      return [];
    }
    return declaredEditPaths(args);
  }

  const declared = declaredEditPaths(args).filter((path) => path.trim() !== '');
  // Virtual targets are filtered below so an internal URI never exposes the
  // engine's backing path.
  if (declared.length === 0) return [];
  // A declared internal URI owns no working-set file; never fall back to the
  // backing path recorded by the edit engine for it. With a mixed move, keep
  // only recorded targets that match a declared filesystem path.
  const external = declared.filter((path) => isFileTarget(path));
  if (external.length !== declared.length) {
    return compactEditPaths(
      recorded.filter((path) => external.some((candidate) => sameTarget(candidate, path))),
      external,
    );
  }
  return compactEditPaths(recorded, declared);
}

/**
 * A partially failed edit reports the files that applied in `perFileResults`;
 * a wholly failed edit has no per-file result to salvage.
 */
function hasSuccessfulEditFile(details: unknown): boolean {
  if (!isRecord(details) || !Array.isArray(details.perFileResults)) return false;
  return details.perFileResults.some(
    (entry) =>
      isRecord(entry) &&
      entry.isError !== true &&
      !(typeof entry.rejected === 'string' && entry.rejected.trim() !== '') &&
      typeof entry.path === 'string' &&
      entry.path !== '',
  );
}

/**
 * The edit engine records the exact successful paths, including rename
 * destinations. Prefer those over reparsing the call's input grammar.
 */
function recordedEditPaths(details: unknown): string[] | undefined {
  if (!isRecord(details)) return undefined;

  if (Array.isArray(details.perFileResults)) {
    const paths: string[] = [];
    for (const entry of details.perFileResults) {
      if (!isRecord(entry) || entry.isError === true) continue;
      if (typeof entry.rejected === 'string' && entry.rejected.trim() !== '') continue;
      if (typeof entry.path === 'string' && entry.path !== '') paths.push(entry.path);
      if (typeof entry.sourcePath === 'string' && entry.sourcePath !== entry.path) {
        paths.push(entry.sourcePath);
      }
    }
    return paths;
  }

  if (typeof details.path !== 'string' || details.path === '') return undefined;
  if (typeof details.rejected === 'string' && details.rejected.trim() !== '') return [];
  const paths = [details.path];
  if (typeof details.sourcePath === 'string' && details.sourcePath !== details.path) {
    paths.push(details.sourcePath);
  }
  return paths;
}

function declaredEditPaths(args: Record<string, unknown>): string[] {
  if (typeof args.path === 'string') {
    const paths = [args.path];
    if (Array.isArray(args.edits)) {
      for (const edit of args.edits) {
        if (!isRecord(edit) || typeof edit.rename !== 'string') continue;
        if (edit.rename !== args.path) paths.push(edit.rename);
      }
    }
    return paths;
  }

  if (typeof args.input !== 'string') return [];
  const input = args.input.startsWith('\uFEFF') ? args.input.slice(1) : args.input;
  // Magic payloads name files in `# path` headers. Read those headers directly
  // so prose brackets are never mistaken for hashline file sections.
  if (args.mode === 'magic' || input.trimStart().startsWith('#')) {
    const paths = splitMagicSections(input).runs.map((run) => run.path);
    return [...new Set(paths.filter((path) => path !== ''))];
  }
  const dialect = patchInputDialect(input);
  const paths = dialect === undefined ? [...getEditInputPaths(input)] : [...patchInputPaths(input, dialect)];
  return [...new Set(paths)];
}

/**
 * Results record absolute paths; the call often named the same file relative.
 * Keep the compact declared spelling when exactly one declared path is a
 * normalized, slash-bounded suffix of the recorded target.
 */
function compactEditPaths(recorded: readonly string[], declared: readonly string[]): string[] {
  const used = new Set<string>();
  const paths: string[] = [];
  for (const path of recorded) {
    const matches = declared.filter((candidate) => !used.has(candidate) && sameTarget(candidate, path));
    if (matches.length !== 1) {
      paths.push(path);
      continue;
    }
    const match = matches[0]!;
    used.add(match);
    paths.push(preferCompact(path, match));
  }
  return paths;
}

function sameTarget(candidate: string, recorded: string): boolean {
  const compact = normalizeMatchPath(candidate);
  const target = normalizeMatchPath(recorded);
  if (compact === '' || target === '') return false;
  if (compact === target) return true;
  if (!isRelativeTarget(compact)) return false;
  return target.endsWith(`/${compact}`);
}

function preferCompact(recorded: string, candidate: string): string {
  const compact = normalizeMatchPath(candidate);
  const target = normalizeMatchPath(recorded);
  if (compact === '' || !isRelativeTarget(compact)) return recorded;
  if (isRelativeTarget(target) && target.length < compact.length) return target;
  return compact;
}

function readDisplayPath(path: string, sources: readonly string[]): string {
  const trimmed = path.trim();
  if (trimmed === '') return '';
  // A literal file name may itself end in selector-like text. The recorded
  // resolved target proves the selector was not peeled by the reader.
  if (sources.some((source) => isSameOrSuffix(source, trimmed))) return trimmed;
  return stripReadSelectorModes(trimmed);
}

function readDetailSources(details: unknown): string[] {
  if (!isRecord(details)) return [];
  const sources: string[] = [];
  const meta = details.meta;
  const source = isRecord(meta) ? meta.source : undefined;
  if (isRecord(source) && typeof source.value === 'string') sources.push(source.value);
  for (const key of ['displayTarget', 'resolvedPath'] as const) {
    const value = details[key];
    if (typeof value === 'string') sources.push(value);
  }
  return sources;
}

/**
 * Read paths may carry `:raw` per range or for the whole file. The working set
 * keeps line selectors but drops raw and other non-line selector modes.
 */
function stripReadSelectorModes(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const head = path.slice(0, cut + 1);
  const tail = path.slice(cut + 1);
  const stripped = tail
    .replace(/:raw(?=[:,]|$)/gi, '')
    .replace(/,raw:/gi, ',')
    .replace(/,raw(?=,|$)/gi, '')
    .replace(/:conflicts(?=:|$)/gi, '')
    .replace(/:img(?=:|$)/gi, '');
  if (stripped === tail) return path;
  return head + stripped.replace(/[:,]+$/, '');
}

const READ_LINE_SELECTOR_PART = /^-?\d+(?:-\d*)?(?:,-?\d+(?:-\d*)?)*$/;

function hasLineSelector(path: string): boolean {
  const colon = path.indexOf(':');
  if (colon <= 0) return false;
  return path
    .slice(colon + 1)
    .split(':')
    .some((part) => READ_LINE_SELECTOR_PART.test(part));
}

/**
 * Translate a valid legacy range window into an inline selector. Successful
 * calls have usable arguments, so this does not police malformed pairs.
 */
function translateLegacyReadPath(args: Record<string, unknown>, path: string): string {
  if (hasLineSelector(path)) return path;
  const startArg =
    intArgument(args.offset) ??
    intArgument(args.start_line) ??
    intArgument(args.startLine) ??
    intArgument(args.from);
  const start = startArg ?? 1;
  const limit = positiveIntArgument(args.limit);
  if (limit !== undefined) return `${path}:${start}-${start + limit - 1}`;
  const end = intArgument(args.end_line) ?? intArgument(args.endLine) ?? intArgument(args.to);
  if (end !== undefined) return `${path}:${start}-${end === -1 ? '' : end}`;
  if (startArg === undefined) return path;
  return start < 0 ? `${path}:${start}` : `${path}:${start}-`;
}

function intArgument(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : undefined;
}

function positiveIntArgument(value: unknown): number | undefined {
  const n = intArgument(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function normalizeMatchPath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

function isSameOrSuffix(target: string, path: string): boolean {
  const recorded = normalizeMatchPath(target);
  const candidate = normalizeMatchPath(path);
  return candidate !== '' && (recorded === candidate || recorded.endsWith(`/${candidate}`));
}

function isRelativeTarget(path: string): boolean {
  return !path.startsWith('/') && !/^[A-Za-z]:\//.test(path) && !path.includes('://');
}

function isDirectoryPath(path: string): boolean {
  const trimmed = path.replace(/[\\/]+$/, '');
  if (trimmed !== path) return true;
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1);
  return name === '.' || name === '..';
}

/**
 * Working-set entries are files, not harness URLs. Only `file://` and
 * `ssh://` name a filesystem that survives a rebuild; anything else with a
 * URI authority is an internal view.
 */
function isFileTarget(path: string): boolean {
  const trimmed = path.trim();
  if (trimmed === '') return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(trimmed)?.[1].toLowerCase();
  return scheme === undefined || scheme === 'file' || scheme === 'ssh';
}

/** Keep one line per path/intent and prevent escaping the surrounding XML tag. */
function sanitizeInline(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}
