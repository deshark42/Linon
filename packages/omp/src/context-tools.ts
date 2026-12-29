/**
 * The extension's context tools. Dispatch and `ctx_search` filtering share
 * this exact-name registry: history text may quote a name without being a call.
 */
export const CONTEXT_TOOLS: Readonly<Record<string, true>> = {
  ctx_note: true,
  ctx_revise: true,
  ctx_zoom: true,
  ctx_search: true,
  ctx_status: true,
  ctx_rebuild: true,
};
