# Changelog

## 0.2.1

- **Thinking-level step-down on case-1 repairs (make the observed break
  non-breakable).** Field triage found the recurring break: runaway `xhigh`
  thinking exhausts the generation budget, the repair distills and continues,
  but the continuation re-runs away at the same thinking level and re-breaks
  until the 3-fix budget is spent. Each case-1 repair now also steps the
  session thinking level down one budget notch via `pi.setThinkingLevel`
  (`high`/`xhigh`/`max` → `medium` → `low` → `minimal`), so the continuation
  thinks less and can finish; repeated truncations converge instead of
  breaking. The distill call is unaffected (runs at thinking `off`). Guarded:
  only after a successful distill, wrapped in try/catch (a missing or failing
  `setThinkingLevel` leaves the repair unchanged), and disabled by
  `PI_TURNBREAKFIX_LOWER_THINKING=0`.
- README records the extension's design principle: unblock any turn break,
  never introduce one — every uncertain path proposes nothing and lets pi's
  built-in recovery settle the turn.

## 0.2.0

- **Mid-answer truncation nudge (case 2).** When a turn stops at the output
  limit with the last content block being text (thinking intact earlier in
  the message — the model thought at length, then got cut off mid-answer),
  the extension appends a hidden nudge to continue exactly from where it
  stopped and continues the turn. No distillation, no context edit: the
  partial answer is useful context and stays. Shares the 3-fixes-per-run
  budget with case 1.
- **Anti-ramble directive on the summary.** The distillation summary now
  carries an appended directive ("Continue directly from this summary — the
  analysis is already done…") so the continuation answers from the summary
  instead of re-deriving the analysis and burning the output budget again
  (observed in the field: the continuation re-thought ~56K chars and
  truncated again).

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