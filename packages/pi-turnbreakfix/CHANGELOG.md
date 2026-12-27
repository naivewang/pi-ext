# Changelog

## 0.3.0

- **The settle is gone: the extension never ends a length-truncated turn.**
  Field feedback: the 0.2.1 graceful settle — ending the turn with a visible
  summary once the 3-continuation budget was spent — was itself experienced as
  a turn break. Ending a turn the user expects to keep working *is* the break.
  Now every recognized truncation (case 1 mid-thinking, case 2 mid-answer) is
  repaired and **continued**, with no cap: case 1 distills + injects the summary
  + continues; case 2 nudges + continues.
- **Final-push escalation.** After 3 standard repairs the case-1 directive
  escalates to a final-push variant demanding an immediate final answer
  ("STOP DELIBERATING… write your FINAL answer NOW") instead of more
  deliberation — the standard directive alone was not enough to stop the
  re-truncation cycle.
- The continuation budget (`MAX_FIXES_PER_RUN = 3`) now only selects the
  directive's force; it no longer stops anything. `Esc` remains the user's stop
  lever; a completed (non-length) response ends the turn naturally. Failure
  paths are unchanged: with no summary to deliver (distill error, empty
  summary) nothing is proposed and pi's built-in recovery takes over.

## 0.2.1

- **Graceful settle when the fix budget is spent — makes the observed break
  non-breakable.** Field triage found the recurring break: an open-ended
  deliberation at a high thinking level re-truncates after every repair,
  spending the 3-continuation budget; the extension then proposed *nothing*
  and the turn ended **broken**. Now, when case 1's budget is spent, the
  extension distills the truncated thinking once more and delivers the summary
  as *visible* content, settling the turn cleanly. The turn never ends broken —
  it ends with the analysis. No continuation is requested, so there is no loop.
  (The task may still need a re-prompt: nothing caps an open-ended deliberation's
  thinking without changing the session's thinking level, which is out of scope
  by design.)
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