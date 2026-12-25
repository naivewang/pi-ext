# pi-turnbreakfix

Two repair mechanisms for broken turns in [pi](https://github.com/earendil-works/pi):

> **Design principle:** the goal is to unblock any turn break and never
> introduce a new one. Every repair path proposes nothing on any uncertainty
> and lets pi's built-in recovery or normal settlement settle the turn —
> turnbreakfix may only ever turn a broken turn into a working one, never the
> reverse.

## 1. Mid-thinking turn-break fix

When the model's thinking exceeds the output limit, the turn stops mid-thinking
and the whole response is lost. This extension handles `turn_end` on an
assistant message with `stopReason: "length"` in two cases:

**Case 1 — turn stopped inside thinking** (last content block is a thinking
block):

1. distills **only that last thinking block** with one LLM call (the same
   `modelRegistry.complete()` path compaction uses),
2. replaces it in the model's context with
   *"your last thinking is too long and caused turn break, here is the summary
   of it:"* + the distilled summary + a directive to answer from the summary
   instead of re-deriving the analysis (append-only `context_edit`: the
   original truncated message stays in the session file, browsable via
   `/tree`),
3. continues the turn once, so the model picks up from the summary instead of
   starting over, and
4. **steps the session thinking level down one budget notch**
   (`pi.setThinkingLevel`, added in 0.2.1) so the continuation cannot re-run
   away at the same level and break again. This was the field-observed break:
   runaway `xhigh` thinking exhausts the generation budget, the repaired
   continuation then re-runs away and re-breaks until the fix budget is spent.
   Repeated truncations keep stepping down (`high`/`xhigh`/`max` → `medium` →
   `low` → `minimal`) and converge, so the turn self-heals. The distill call
   itself is unaffected (it runs at thinking `off`). Disable with
   `PI_TURNBREAKFIX_LOWER_THINKING=0`.

**Case 2 — turn stopped mid-answer after thinking** (last content block is
text, thinking present earlier in the message; added in 0.2.0): the thinking
is intact and the partial answer is useful context — nothing to distill. The
extension appends a hidden nudge ("continue exactly from where you left
off") and continues the turn. No context edit: the partial answer stays in
context.

Guards: max 3 fixes per run (shared by both cases); on any failure (distill
error, Esc, empty summary, budget exhausted) nothing is proposed and pi's
built-in truncated-response recovery or normal settlement takes over.
Truncation with no thinking at all, and context-overflow cases, are
deliberately out of scope.

## 2. Patient server-break retries (10x window)

When a server is down, restarting, or still loading its model (e.g. llama.cpp
`503 {"message":"Loading model"}`), pi's built-in agent retry gives up after 3
attempts — a ~14s window (2s+4s+8s). Far too short for a model that takes
minutes to load.

pi exposes no retry hooks to extensions, so this extension wraps
`globalThis.fetch` (pi's providers resolve it at call time) with a patient
retry layer sitting **below** pi's own retry machinery:

- **Retried:** connection-level errors (`ECONNREFUSED`, `UND_ERR_SOCKET` /
  "other side closed", "socket hang up", "terminated", `ECONNRESET`,
  `ETIMEDOUT`, … — matched through the error `cause` chain) and HTTP
  **502/503/504** responses.
- **Window:** default **140s ≈ 10x** pi's default agent-retry window; backoff
  2s doubling, capped at 60s per sleep. Stacks with pi's own retries.
- **Never retried:** 429/500 (pi's retry logic owns rate-limit/quota
  handling), aborts, and pi's own timeouts — `Esc` always wins via the
  request's `AbortSignal`.
- Anything outside the window or outside the error class passes through
  untouched, so pi's retry/compaction/settlement still runs on top.

## Install

```bash
pi install npm:pi-turnbreakfix
```

## Configuration (env)

| Variable | Default | Meaning |
|---|---|---|
| `PI_TURNBREAKFIX_WINDOW_MS` | `140000` | Patient-retry window in ms (`0` disables retries) |
| `PI_TURNBREAKFIX_DISABLE=1` | — | Disable the fetch wrapper (mechanism 2 only) |
| `PI_TURNBREAKFIX_LOWER_THINKING=0` | — | Skip the thinking-level step-down on case-1 repairs (mechanism 1) |

## Tests

`npm test` (Node ≥ 23.6; CI runs Node 24) covers both mechanisms:

- **part-a — patient fetch**: error classification (cause-chain walk, undici
  codes/names, message patterns), backoff/window math, and the wrapper itself
  against both a fake transport and **real local HTTP servers**: 503
  "Loading model" → recovery, ECONNREFUSED → server comes up mid-retry,
  mid-flight socket termination, abort during a slow response — plus the
  `session_start` wrapper installation (idempotent across `/reload`,
  `PI_TURNBREAKFIX_DISABLE=1` honored).
- **part-b — turn-break fix**: the `turn_end` handler against a fake pi
  harness — happy path (drafts + continuation), the guard table (only
  `length` stop + trailing thinking triggers), distill-failure and
  empty-summary fallbacks, the 3-fixes-per-run loop guard, and prior-draft
  preservation.

Note: Node builds without compiled-in TypeScript support (some distro
packages) cannot run these tests with the system `node` — that affects
every package in this repo locally; CI is the reference runner.