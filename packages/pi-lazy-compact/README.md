# pi-lazy-compact

**Context-spill compaction** — deterministic, zero-LLM compaction for pi,
plus lazy re-read of everything it spills. When pi fires compaction, the
hook **immediately returns a spill document** in place of the old region —
no LLM call, no prefill, instant, cannot 400 — and writes the full pre-spill
context to a dump file. Spilled detail stays recoverable: `history_pull(from,
to?)` re-reads an entry-ID span (tail-appended tool result → the next turn is
a cache read + the pulled chunk), or read the dump file / raw session file.

Two pinned protocol tools — registered from turn 0 and never changed, so the
tool list never adds a prefix-invalidation axis:

| Tool | What it does |
|---|---|
| `history_pull` | re-read a spilled span on demand |
| `context_postfix` | agent-initiated partial compaction of recent settled turns (0.4.0) |

Pure logic lives in `lazy-compact-core.ts` / `postfix-core.ts` (no pi
imports); the pi wiring is `lazy-compact.ts`. The prefix-cache proofs that
shaped the design live in `test/` (fake infra + part-a–h).

Version history: 0.3.0 → 0.5.1 below; the pre-0.3.0 LLM-summary design is
retired — its record is [CHANGELOG.md](CHANGELOG.md) ("0.2.10 and earlier")
and the v0.2.9 tarball.

One-liner: **pin the form, stream the data, page the detail.**

## 0.3.0 — the redesign: compaction IS the context spill

pi's default compaction (an LLM summarization call + a rebuild) is
**inferior and strictly deprecated** by this extension: it costs full
prefills, can 400 at the context ceiling, and its quality depends on model
compliance. 0.3.0 replaces it with a deterministic **context spill**:

- **SPILL (the compaction itself)** — when pi fires `session_before_compact`,
  the hook *immediately* returns a spill document in place of the old region.
  **Zero LLM calls, zero prefills, instant, cannot 400.** The doc contains:
  - *Head-ups*: the flattened condensed history (0.3.1 — never the whole
    previous doc; older regions fold into compact *Past regions* lines)
  - *Region digest*: deterministic file ops of the spilled region
    (read / modified — from pi's own `preparation.fileOps`)
  - *Archive*: entry-ID spans covering the spilled region
  - *Re-read channels*, listed in the doc: `history_pull` spans → the spill
    dump file → the raw session file
- **DUMP** — the full session context is written to
  `~/.pi/agent/lazy-compact/dumps/<sessionId>-<ts>.md` on every spill: the
  definitive re-read source and a seed for a fresh session if ever wanted.
- **RE-READ (on demand, and on failure)** — the agent re-reads spilled
  detail instead of remembering it: `history_pull(from, to?)` (tail-appended
  tool result → next turn is a cache read + the pulled chunk), the dump
  file, or the session file. Pull errors point at the dump/session file.
- **STRICT DEPRECATION, monitored** — the hook always produces the
  compaction (or a clean cancel on abort/error), so the default path never
  runs; a `session_compact` listener alarms loudly if a legacy
  (`fromExtension: false`) compaction ever lands.
- **Retired in 0.3.0**: the hot/cold LLM summarization path, the
  `compact_ack` protocol tool, and live-call snapshot capture.
  `history_pull` remains the single pinned protocol tool.

The mental model, unchanged: **only the template is pinned in the prefix —
the form is pinned, the data streams, the detail is paged.**

### 0.3.1 patch — the spill doc no longer nests

0.3.0 embedded the previous compaction doc **verbatim** under Head-ups. Each
spill therefore carried the whole previous doc, which carried the one before,
and so on: the doc grew without bound (and inherited whatever bloat the old
legacy LLM summaries had accumulated), so the post-compaction prefill shrank
only slowly and never settled. **"Grows slowly and never shrinks" was this.**

`buildSpillDoc` now **flattens** the previous doc (deterministic parser,
`parseSpillDoc`): the innermost head-ups are kept, every older region folds
into one compact *Past regions* line (`- ~146563 tokens spilled: e1→e9,
e10→e14` — spans stay pullable), and the Archive carries only the current
region. Doc size is bounded: constant head-ups + one small line per spill.
Legacy LLM summaries are carried verbatim as the head-ups (bounded by the
model's own output) and become the root of the flattened chain — existing
sessions migrate on their next spill.

Also new: `node scripts/spill-anatomy.mjs <session.jsonl>` — prints per
compaction the doc size + nesting depth, kept-tail size, biggest tail
messages, and the next turn's usage, so the post-compaction prefill can be
accounted for (system+tools + doc + tail, all fresh to the server after the
prefix shape changes). The other lever is pi's `compaction.keepRecentTokens`
(default 20000) — the kept tail is the prefill floor; the spill makes
smaller tails safe because detail is pullable.

### 0.3.2 patch — re-read fidelity

Field feedback showed the re-read path truncating exactly the content it
exists to recover:

- **`history_pull` returned 2KB previews.** It reused pi's
  `serializeConversation`, which caps every tool result at 2000 chars, under
  a 12,000-char total cap. Pulled test output / error text / file contents
  came back truncated. New `serializeFaithful`: same format, zero
  truncation; the total cap is now 200,000 chars — a headroom-sized guard
  (fits the post-spill context window), not a preview size.
- **Dumps were not byte-complete** (same 2KB cap — real dumps carried a
  dozen `…truncated` markers). Dumps now carry the full pre-spill context
  verbatim. Wording fixed to match: a dump is the *pre-spill* context;
  regions spilled by older compactions live in their own dumps and in the
  raw session file.
- **The chain-start sentinel was false at depth.** "this is the first
  spill" was inherited verbatim into every later doc. It is now a statement
  that stays true at any depth, and old sentinels self-heal on the next
  spill.
- **The doc parser now recognizes early-0.3.0 field docs** (plain header,
  no `— context spill` suffix) instead of carrying them verbatim as foreign
  legacy summaries.

### 0.3.3 patch — post-spill focus (for weak/local models)

Field observation: tool-calling struggled (huge thinking before a simple
command call) **immediately after compaction, at small context** — so it is
the post-spill prompt *shape*, not context length. pi replays the doc as a
USER message and may cut the tail mid-turn at an assistant entry; for a weak
model that is a wall of imperative text followed by an orphaned mid-task
reply referencing just-spilled context. Three deterministic fixes:

- **The tail now starts at a clean turn boundary** (`alignTailStart`:
  advance pi's cut to the next user message, bounded scan, fallback to
  pi's cut) — a user request is a clean few-shot anchor.
- **The doc no longer issues standing imperatives.** "Do not assume you
  remember — re-read what you need" forced a meta-decision on every turn.
  Now: older work is archived and pullable on demand; *nothing changes
  about how you work — continue normally.* The re-read contract lives in
  exactly one place (the `history_pull` system-prompt guideline).
- **The head-ups are explicitly framed as a RECORD, not instructions** —
  for legacy sessions they are a stale task brief ("## Next Steps…") in a
  user message, which a weak model can read as current orders.
- **Past regions are actually bounded** (20 newest lines + one pointer for
  the rest) — one line per spill was linear, not the "bounded" 0.3.1
  claimed.
- New diagnostic: `node scripts/tool-focus.mjs <session.jsonl>` — per-turn
  context size, distance since the last tool-call example, thinking size,
  stop reason; plus a ranked shortlist of heavy-thinking turns.

---

## 0.4.0 — post-fix: agent-initiated partial compaction

The spill handles *threshold* compaction, but between two spills the context
keeps growing — resolved turns (test output already read, sub-task finished,
decision settled) pile up as dead weight. 0.4.0 adds a second, **agent-
initiated** compaction: `context_postfix`.

- **Window = whole settled turns.** The agent picks it with `turns` (the N
  most recent settled turns) or `since` (from the turn containing a text).
  The in-flight turn is never a candidate — you cannot compact what is
  still being written.
- **The agent guides the summary.** `guide` is required: what must survive
  (decisions + rationale, file states, exact commands/outputs, open threads)
  and what may go. A standalone request — `[POSTFIX_SYSTEM_PROMPT] +
  [guide + serialized window]` — produces the summary; `mode: "omit"`
  skips the call entirely.
- **Applied as append-only context edits.** The window's first entry carries
  the replacement text *in place*, the rest are omitted (pi's `context_edit`
  entries). Originals are never touched: they stay in the session file and
  `history_pull(from, to)` re-reads them — the same recovery channel as a
  spilled region. Edits take effect from the next provider request.
- **Failure-safe.** Provider error, empty/short summary, silence timeout
  (activity-aware, the qq pattern) → zero edits applied, loud tool error,
  window intact.
- **Cache laws (part-g).** The detached call reads nothing from cache and
  prefills the whole window — and on a real `-np 1` slot it *evicts* the
  main KV, so the next main turn re-prefills from the first edited entry.
  A prefix-extension shape (live system + tools + context up to window end
  + guide) would cache-read everything but the guide — measured, documented
  as the alternative. The edit's re-prefill cost is shape-independent: it
  is intrinsic to post-fix.
- **Logged and counted.** Each post-fix is a `postfix` log entry (span,
  freed tokens, guide, summary preview — rendered in the transcript) and
  counts in session usage (`kind: "postfix"`).

Pure logic lives in `postfix-core.ts` (window resolution, guards,
replacement builder — no pi imports); tests: part-e (window), part-f
(wiring), part-g (cache laws).

---

## 0.5.0 — spill memory: what deep spill chains do to weak models

> **Field evidence first.** Long spill chains on a weak local model showed the
> 0.3.x doc bounded its size by discarding exactly the semantic content that
> makes compaction useful: after N spills the in-context memory was a frozen
> sentinel + hex span IDs + the newest region's labels. The result — decision
> deadlocks re-derived over many consecutive thinking turns, mega-thinking
> blocks ending in the model telling itself to break its own loop, and
> aborted spirals poisoning the kept tail and few-shotting later turns into
> the same loop — and the model **cannot self-report** any of it. 0.5.0 fixes
> the mechanisms, all deterministic, zero-LLM. (Full field detail:
> [CHANGELOG.md](CHANGELOG.md) § 0.5.0.)

### The memory collapse — fixed by the rolling region history

*Past regions* is no longer a pile of hex span lines. Each of the **5 newest
regions** keeps a record — tokens, span ids, and a few user-message labels:

```
## Past regions (already spilled — spans pullable with history_pull, newest last)

- 2 older regions (span IDs in their spill dumps — … )
- ~313827 tok · 18 spans: a614c58f→3c21d1b6, … · labels: "Local deploy complete…" · "make pr" · "it will be 0.3.10" · +15 more
- ~316682 tok · 13 spans: … · labels: "…"
```

Every spill **folds the previous doc's Archive labels into the record** before
the bound applies — the semantic trail survives arbitrarily deep spill chains
instead of decaying to hex at each flattening. Older regions fold into one
counted pointer line (their span IDs live in their spill dumps). Pre-0.5.0
docs migrate on their next spill. Labels are sanitized single-line
(`sanitizeLabel`) — multi-line user text no longer corrupts the line-oriented
format.

### The orphaned tail — fixed by using what pi already reports

pi fires threshold compaction **after** an assistant turn and **before** the
next user message exists (`_checkCompaction` runs on the last assistant
message) — so 0.3.3's forward scan could never find the anchor: most field
spills kept a tail starting mid-thought with zero user messages. The fix uses
what pi already hands the hook — `preparation.isSplitTurn` and
`turnPrefixMessages` (the split turn's user request):

- **small turn prefix** (≤ 24k chars) → move the cut back to the turn's user
  message: the tail grows by at most one turn, but every kept turn is
  self-contained — a user request is a clean few-shot anchor;
- **large prefix** → keep pi's cut and carry the request into the doc as a
  bounded anchor (*"The kept tail continues an in-progress turn whose opening
  was spilled with this document — the user request that started it: …"*);
- **leading aborted spiral** (> 8k chars, `stop=aborted`) → skipped at the
  head of the tail (never emptying it; small aborted turns and completed
  turns are kept — signal, not poison).

All of it is `resolveTailStart` in core (`alignTailStart` remains the cheap
forward case); the spill notification and `details.lazyCompact` record the
adjustment (`turn-start` / `anchored` / `pi-cut`, skipped spiral).

### The canary — because the model can't self-report

A per-spill watcher on `agent_settled` inspects the post-compaction turns for
the field signatures (`detectDegeneration` in core):

| signature | rule |
|---|---|
| `aborted-spiral` | `stop=aborted` + > 8k chars of thinking |
| `stalled-loop` | > 25k chars of thinking + no tool call (`stop≠toolUse`) |
| `mega-thinking` | > 60k chars of thinking, any stop |

On a hit it warns **once per spill** — advisory only, it never blocks or
edits anything. The suggested remedies are the ones the field session proved
work: `context_postfix(mode: "omit")` on the spiralled turn, or seeding a
fresh session from the latest dump.

**Repair-aware (0.5.1):** entries a later `context_edit` tombstones —
pi-turnbreakfix repairs, pi's built-in overflow recovery, content
replacements — are skipped: the harness already repaired the turn, so the
canary stays silent about it. Unrepaired degenerate turns are still flagged.

### qq interplay — decision: no change

`history_pull` stays **blocked** in `/qq`/`/qqro` side turns: its result is
appended to the conversation as context, and a side turn must not touch
mutable context at all. `/qqro` can still read the spill dump files with
`read`. The decision is pinned by a regression test in pi-qq.

Pure logic + tests: `lazy-compact-core.ts` (`resolveTailStart`,
`detectDegeneration`, rolling records in `buildSpillDoc`/`parseSpillDoc`);
`test/part-h-spill-memory.test.ts` (history + round-trip, tail resolution,
spiral skip, canary signatures); part-d updated for the record format.

## 0.5.2 — postfix: prefix-extension shape + pi's own timeout

### Postfix shape — prefix extension: prefill ONLY the summary part

The 0.4.0 post-fix issued a **detached** request — `[POSTFIX_SYSTEM_PROMPT] +
[guide + serialized window]` — that shared no prefix with the live context.
On a single-slot server (`-np 1` — field-confirmed via `/props
total_slots=1` on the llama.cpp backend) that defeated the feature's goal:
the detached call prefilled the whole window *and* replaced the slot's KV, so
the next main turn re-prefilled EVERYTHING.

The goal, restated: `[start..end0][window]` → `[start..end0][new summary]`,
with prefill happening **only for the summary part**. So the summary request
now replays the live prefix verbatim (part-g's L2 — the runtime default):

```
[getSystemPrompt() + declared tools + live context up to window end + guide message]
```

The side call **cache-reads everything but the guide** (fresh prefill = the
guide alone), keeps the slot warm with the live prefix (no eviction), and the
next main turn cache-hits `[start..end0]` — the only post-fix prefill is
`[new summary]` + the turn's own new content (L4 — intrinsic to any
mid-context edit, and now the WHOLE cost).

For the replay to be exact: the **system prompt** comes from
`ctx.getSystemPrompt()` (pi keeps it in step with what the provider sees; the
compaction protocol moves to the head of the guide message — replacing the
system prompt would diverge the prefix at position 0); the **tools** are the
DECLARED set (`getActiveTools()` ∩ `getAllTools()`) — not `ctx.tools`, the
wider callable set, which would diverge the prefix at the tools (L3); the
**messages** come from `buildSessionProjection()` (`agent.state.messages` IS
the projection), cut at the window's last entry. The guide message carries a
window locator (turn count + the window's first user text) — the edit
replaces exactly the resolved entries, so the model must know which turns
are the window.

The detached shape remains as a **fallback** for pi versions lacking these
inputs — flagged `shape: "detached"` in details/log.

### Postfix timeout — pi's own timeout, not a bespoke timer

The standalone `context_postfix` request used to carry its own hard-coded
2-minute silence timer (0.4.0's "qq pattern"). That was a second timeout
policy living next to pi's: pi governs every LLM call with a **global HTTP
idle timeout** (the `httpIdleTimeoutMs` setting — undici `bodyTimeout`/
`headersTimeout` on the shared dispatcher; default 5 min, `0` disables it)
plus the **run's abort signal** (esc). A bespoke timer can only contradict
that setting — stricter when it is looser (killing a slow-but-active local
model call), looser when it is disabled (overriding an explicit choice). So
the timer is gone: the request now carries the tool call's abort signal (the
same signal pi's agent loop passes to the main stream and to every tool),
hangs are governed by `httpIdleTimeoutMs` like every other pi request, and
an aborted call returns a clean `cancelled (aborted)` tool error with nothing
applied. `POSTFIX_SILENCE_TIMEOUT_MS` is removed; part-f pins the abort path.

---

## Background: why pi's compaction costs two full prefills

> **Historical framing (0.2.x era).** The hot-summary mechanism documented
> from here through Part C was retired in 0.3.0 (compaction is now zero-LLM).
> Its proofs still matter: the prefix-extension law they established governs
> the current design — `history_pull` results are tail-appended, the tool
> template stays pinned, and `context_postfix`'s summary call is measured
> against the same laws (part-g) — its 0.5.0 prefix-extension shape IS that
> law applied to post-fix. The fake infra + part-a–d tests remain in
> `test/` as the proof harness.

Prefix caches are keyed on the exact token prefix. Today's pi compaction:

1. **Summary call** — a fresh prompt (separate summarization system prompt +
   serialized span, `cacheRetention: "none"`) → zero cache reuse, full
   prefill, no cache write.
2. **First post-compaction turn** — context rebuilt as
   `[system, summary, kept-tail]`; the kept tail no longer follows the same
   prefix as before → its cache is dead too → full prefill of the rebuild.

Lazy compaction attacks both: A makes the summary call a cache read; B makes
the discarded detail recoverable at bounded on-demand cost; C keeps the tool
surface from adding a third invalidation axis.

## Part A — hot summary

Proven:

- legacy shape: `cacheRead = 0`, full prefill of the span, and (with
  `cacheRetention: "none"`) a repeat costs it again;
- hot shape: the request **strictly starts with** the last live request →
  the entire live context is a cache read; the fresh prefill is *only* the
  appended instruction (< 2% of the context);
- the side channel never leaks: the instruction is not persisted as a
  session message and never appears in the rebuilt context;
- prefill 2 (the post-compaction rebuild) remains — unavoidable for any
  middle-deletion — but it is the *small* post-compaction context.

The `compact_ack` tool call is the response contract: success is
`stopReason: toolUse && name === "compact_ack"`, so a model that ignores the
instruction and continues the task produces a **detectable protocol
violation** (retry cache-warm, then fall back to the legacy separate-prompt
call) instead of a silently corrupted summary.

## Part B — archive + on-demand pull

The document:

```
## Head-ups                      <- always in-context
- Decision: retry uses exponential backoff ...
- Open: flaky test in scheduler.spec.ts

## Archive (pull up with history_pull)   <- one line per pull-up-able unit
- [A1] entries e2-e5: explored 3 approaches; rejected A (perf), B (deps)
- [A2] entries e6-e9: retry loop implementation; final state all green
```

Design rule: **between compactions the prompt is append-only** — including
the document. A consumed archive line is NOT dropped at pull-up time; the
drop is batched into the next compaction, which rewrites the document
anyway. Proven:

- pull-up turns are strict prefix extensions — cache stays warm, and the
  pull-up request's fresh prefill is **exactly** the pulled chunk (+ the tool
  call): the "lazy prefill" pays only for what it pulls;
- counter-example: dropping the pulled line immediately rewrites the prompt
  at slot 1 → not a prefix extension → full re-prefill *including the chunk
  that was just paid for*;
- the next compaction batches the rewrite (one full prefill of the small
  context): consumed line dropped, un-consumed line carried forward, pulled
  essence absorbed into head-ups; the append-only chain resumes.

## Part C — pinned tool template

Real providers serialize `tools` **before** the messages — the tool list is
inside the cache key; pi additionally rebuilds the system prompt with the
tool names, so a tool change touches TWO prefix elements. Lazy compaction
bundles both protocol tools into the template at session start:

```
template = [steady-state tools, compact_ack, history_pull]   // never changes
```

Both are extension-registered (no MCP server race), tiny, and
protocol-critical — ~100 tokens/turn from turn 0 buys the strongest
invariant. Proven:

- **C1 bundled**: live turns, the hot summary request, the post-compact
  rebuild and all pulls carry byte-identical tool lists; the *only* non
  prefix-extension in the whole session is the compaction rebuild;
- **C2 general law**: adding/changing any tool mid-session busts the cache
  like a mid-prompt edit (`cacheRead = 0` in the sim);
- **C3 the `compact_ack` trap**: injecting the ack tool only into the
  summary request diverges at the tool list → the entire hot prefix is lost.
  (Deferring it to a rebuild boundary is cache-free but costs the first hot
  summary of the session — bundling from turn 0 is simpler and strictly
  better.)

The entry TABLE never goes in the schema: `history_pull(from: entryId,
to?)` is a stable pipe taking any entry-ID span; the table of valid entries
lives in the Archive section (it must be there anyway — the skims make pulls
targetable), and stale/unknown IDs are rejected client-side with a
self-correcting tool-result error.

## How this sits on pi's tool/MCP expansion policy

Findings from the installed pi (`docs/mcp.md`, `docs/cli.md`,
`dist/core/agent-session.js`, `dist/extensions/tool-search/`):

- **Exposure tiers**: MCP tools default to `codemode` — *never declared to
  the model* (reachable only via codemode scripts), so a fleet of MCP servers
  costs zero prompt tokens and can't bust the prefix. `direct` = declared
  like built-ins; `deferred` = declared only after discovery; `hidden` =
  unreachable.
- **`tool_search` (off by default)** is pi's own lazy-tool mechanism: a BM25
  search over undeclared tools whose matches "are declared for the next model
  call". Loaded tools are **sticky per branch** — "recorded in the session
  like other tool changes, so they stay declared on that branch" and survive
  `/tree`, resume, fork. So each discovery costs ONE intentional re-prefill,
  then the list is stable.
- **pi is explicitly cache-aware about the tool list**: "tools that stay
  active keep their current order and newly active ones are appended, so
  reordering the same names does not change the prompt (#11495)". Server
  tool-list changes follow the same append-only discipline ("new tools are
  added").
- **Startup race**: servers connect in the background at session start; the
  first prompt waits up to 10 s for `direct`-tool servers only. A `direct`
  server that connects later grows the list → one intentional re-prefill.

Consequence for lazy compaction: the invariant is really **one prefix
lineage per tool-list generation**. Pi's own expansion events (tool_search
load, direct server connect, `/mcp` toggle, `/reload`) start a new
generation with one paid re-prefill — same economics as a compaction
rebuild. Lazy compaction adds **no new generation events**: both protocol
tools exist from generation 0 and never change; every hot summary request
just extends whichever lineage is current.

## The fake infra (test/fake/)

| file | what it fakes |
|---|---|
| `session.ts` | pi's session: append-only entries + compaction-aware projection (newest compaction wins; context = `[summary] + messages from firstKeptEntryId`), mirroring `dist/core/session-manager.js` |
| `provider.ts` | the LLM + prefix cache. Prompts serialize to canonical strings (1 char ≈ 1 token); `tools` serialize between system and messages — inside the cache key, like real providers; `cacheRead` = longest cached prompt that is a string prefix of the request; `freshInput` = the rest; `cacheRetention: "none"` reads but writes nothing |
| `agent.ts` | scripted scenario: user task + N rounds of (assistant tool call → tool result) + final answer, on a pinned tool template |

Deliberately not modeled: cache TTL/expiry, sub-message cache breakpoints (a
real provider may credit a partial hit up to the last breakpoint before the
divergence — the oracle only credits whole-prompt prefixes, so measured
savings are **conservative**), pricing tiers, branches/tree, context_edit.

## Run

```bash
cd pi-ext && npm install
npm test                                  # from the root (all packages)
# or just this package:
cd packages/pi-lazy-compact && npm test   # node --test test/**/*.test.ts
```

## The real extension

`extensions/lazy-compact.ts` wires the design to pi's actual extension API —
no pi core changes needed:

- **Spill compaction** — `session_before_compact` returns the spill doc
  immediately (`buildSpillDoc` in `lazy-compact-core.ts`: head-ups + region
  digest from pi's `preparation.fileOps` + archive spans + re-read channels;
  rolling 5-region history with labels since 0.5.0). The full pre-spill
  context is written to `~/.pi/agent/lazy-compact/dumps/<sessionId>-<ts>.md`
  on every spill. The hook always produces the compaction (or a clean cancel
  on abort/error), so pi's legacy LLM compaction never runs; a
  `session_compact` listener alarms loudly if a legacy (`fromExtension:
  false`) compaction ever lands.
- **Tail alignment (0.3.3 / 0.5.0)** — `resolveTailStart` keeps the
  post-spill tail self-contained: move the cut back to the turn's user
  message when the split turn's prefix is small (≤ 24k chars), otherwise
  carry the request into the doc as a bounded anchor; a leading aborted
  spiral (> 8k chars) is skipped at the head of the tail.
- **Re-read** — `history_pull(from, to?)` reads the raw branch (summarized
  entries are still on disk), serializes the span faithfully (no 2KB
  previews; 200k-char headroom cap), and tail-appends it as a tool result.
  Unknown IDs get a self-correcting error pointing at the dump / session
  file.
- **Degeneration canary (0.5.0 / 0.5.1)** — a per-spill `agent_settled`
  watcher flags aborted spirals / stalled loops / mega-thinking in the
  post-compaction turns (advisory only, once per spill), and skips entries a
  later `context_edit` tombstones — pi-turnbreakfix repairs and pi's own
  overflow recovery are never flagged.
- **Agent-initiated partial compaction (0.4.0)** — `context_postfix`
  (`postfix-core.ts`: window resolution, guards, replacement builder — pure,
  no pi imports) compacts the N most recent settled turns with an
  agent-guided summary, applied as append-only `context_edit` entries.
  Failure-safe: any problem → zero edits applied, loud tool error, window
  intact. The summary call (0.5.0: prefix-extension shape — replays the live
  prefix so prefill hits only the summary part; the detached call is the
  fallback) carries the tool call's abort signal and is governed by pi's
  global HTTP idle timeout like every other request (0.5.0 removed the
  bespoke silence timer).
- **Diagnostics** — `scripts/spill-anatomy.mjs <session.jsonl>` (per
  compaction: doc size, nesting depth, kept-tail size, next turn's usage)
  and `scripts/tool-focus.mjs <session.jsonl>` (per-turn context size,
  distance since the last tool-call example, thinking size, stop reason,
  heavy-thinking shortlist).

### Install

```bash
pi install npm:pi-lazy-compact
```

Then `/reload` inside pi (or just start pi). A fresh session's declared tool
list includes the two pinned protocol tools (`history_pull`,
`context_postfix`) — the `compact_ack` tool of the retired 0.2.x design is
gone.

### Trying it on a real case

1. Run a normal long session (any task; ~20+ turns or until the context
   threshold approaches).
2. Trigger compaction: `/compact` (or let the threshold fire).
3. Expected: a `context spill — N spans, ~M tokens spilled (no LLM call);
   session continues; re-read via history_pull or <dump path>`
   notification. The compaction entry's `details.lazyCompact` records the
   spill (and the tail adjustment).
4. In the next turn, ask for something that only the spilled region
   contains (an exact earlier error message, a command you ran, a file's
   earlier state). The model should call `history_pull` with an Archive span
   and answer from the pulled raw text.
5. Check the session file: the compaction entry's `summary` is the spill doc
   (Head-ups / Region digest / Archive / Past regions); the dump file under
   `~/.pi/agent/lazy-compact/dumps/` carries the full pre-spill context.
