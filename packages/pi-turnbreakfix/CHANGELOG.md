# Changelog

## 0.1.0

Initial release. Two mechanisms:

- **Mid-thinking turn-break fix.** When a turn stops at the output limit
  inside a thinking block (`stopReason: "length"`, last content block
  `thinking`), the extension distills only that thinking block with one LLM
  call, replaces it in the model's context with "your last thinking is too
  long and caused turn break, here is the summary of it:" + the distilled
  summary (append-only `context_edit` — the original stays in the session
  file), and continues the turn once. Field-verified: a 17K-char truncated
  thinking was distilled to a 9.8K-char summary and the turn continued from
  it. Guarded at 3 fixes per run; on any failure pi's built-in
  truncated-response recovery takes over.
- **Patient server-break retries (10x window).** A `globalThis.fetch` wrapper
  retries connection-level failures (`ECONNREFUSED`, `UND_ERR_SOCKET` /
  "other side closed", "socket hang up", "terminated", …) and HTTP
  502/503/504 ("Loading model", server unavailable) with a default 140s
  window (~10x pi's default agent-retry backoff of 2s+4s+8s), 2s doubling
  backoff capped at 60s. Aborts and pi timeouts always pass through; 429/500
  are left to pi's own retry logic. Field-verified against a fake server
  (503 x4 then success) and a dead port. Knobs: `PI_TURNBREAKFIX_WINDOW_MS`,
  `PI_TURNBREAKFIX_DISABLE=1`.