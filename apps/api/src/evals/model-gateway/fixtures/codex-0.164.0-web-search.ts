// Captured from Codex 0.164.0 with `web_search = "live"`: the hosted tool it
// adds to `tools`, and the `web_search_call` item it replays in `input` on the
// next turn.
export const codex0164WebSearchTool = {
  type: 'web_search',
  external_web_access: true,
  search_content_types: ['text', 'image'],
};
export const codex0164WebSearchCall = {
  type: 'web_search_call',
  id: 'ws_1',
  status: 'completed',
  action: { type: 'search', query: 'vitest toStrictEqual' },
};
